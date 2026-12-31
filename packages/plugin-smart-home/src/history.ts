import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import type {
  SmartHomeDevice,
  SmartHomeHistorySummary,
  SmartHomeMount,
  SmartHomeRoom,
  SmartHomeState,
} from "@hl/contracts";
import { checkLayoutInvariants, type WorldPosition } from "./layout.ts";
import {
  MAX_DEVICES,
  MAX_ROOMS,
  colorSchema,
  deviceNameSchema,
  mountSchema,
  roomDepthSchema,
  roomNameSchema,
  roomWidthSchema,
  roomXSchema,
  roomZSchema,
  smartHomeDeviceSchema,
  roomSchema,
  worldPositionSchema,
} from "./schemas.ts";

export const MAX_HISTORY = 50;

export interface DeviceMetaSnapshot {
  name: string;
  roomId: string;
  worldPosition: WorldPosition;
  mount: SmartHomeMount;
}

export interface RoomSnapshot {
  name: string;
  color?: string;
  x: number;
  z: number;
  width: number;
  depth: number;
}

export interface DeviceMove {
  deviceId: string;
  from: WorldPosition;
  to: WorldPosition;
}

export type StructuralOp =
  | { kind: "addDevice"; device: SmartHomeDevice }
  | { kind: "removeDevice"; device: SmartHomeDevice }
  | {
      kind: "updateDevice";
      deviceId: string;
      before: DeviceMetaSnapshot;
      after: DeviceMetaSnapshot;
    }
  | { kind: "addRoom"; room: SmartHomeRoom }
  | { kind: "removeRoom"; room: SmartHomeRoom }
  | {
      kind: "updateRoom";
      roomId: string;
      before: RoomSnapshot;
      after: RoomSnapshot;
      deviceMoves: DeviceMove[];
    };

export interface SmartHomeHistoryEntry {
  id: string;
  label: string;
  at: number;
  do: StructuralOp;
  undo: StructuralOp;
}

export interface SmartHomeHistoryFile {
  schemaVersion: 1;
  revision: number;
  undo: SmartHomeHistoryEntry[];
  redo: SmartHomeHistoryEntry[];
}

export interface ParsedSmartHomeHistoryFile {
  ok: true;
  history: SmartHomeHistoryFile;
}

const deviceMetaSnapshotSchema = z.strictObject({
  name: deviceNameSchema,
  roomId: z.string({ error: "roomId 必须是字符串" }).min(1, { error: "roomId 不能为空" }),
  worldPosition: worldPositionSchema,
  mount: mountSchema,
});

const roomSnapshotSchema = z.strictObject({
  name: roomNameSchema,
  color: colorSchema.optional(),
  x: roomXSchema,
  z: roomZSchema,
  width: roomWidthSchema,
  depth: roomDepthSchema,
});

const deviceMoveSchema = z.strictObject({
  deviceId: z.string({ error: "deviceId 必须是字符串" }).min(1, { error: "deviceId 不能为空" }),
  from: worldPositionSchema,
  to: worldPositionSchema,
});

const structuralOpSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("addDevice"),
    device: smartHomeDeviceSchema,
  }),
  z.strictObject({
    kind: z.literal("removeDevice"),
    device: smartHomeDeviceSchema,
  }),
  z.strictObject({
    kind: z.literal("updateDevice"),
    deviceId: z.string({ error: "deviceId 必须是字符串" }).min(1, { error: "deviceId 不能为空" }),
    before: deviceMetaSnapshotSchema,
    after: deviceMetaSnapshotSchema,
  }),
  z.strictObject({
    kind: z.literal("addRoom"),
    room: roomSchema,
  }),
  z.strictObject({
    kind: z.literal("removeRoom"),
    room: roomSchema,
  }),
  z.strictObject({
    kind: z.literal("updateRoom"),
    roomId: z.string({ error: "roomId 必须是字符串" }).min(1, { error: "roomId 不能为空" }),
    before: roomSnapshotSchema,
    after: roomSnapshotSchema,
    deviceMoves: z.array(deviceMoveSchema).max(MAX_DEVICES),
  }),
]);

const historyEntrySchema = z.strictObject({
  id: z.string({ error: "id 必须是字符串" }).min(1, { error: "id 不能为空" }),
  label: z.string({ error: "label 必须是字符串" }).min(1, { error: "label 不能为空" }),
  at: z.number({ error: "at 必须是数字" }).finite("at 必须是有限数字"),
  do: structuralOpSchema,
  undo: structuralOpSchema,
});

export const smartHomeHistoryFileSchema = z.strictObject({
  schemaVersion: z.literal(1, { error: "history schemaVersion 必须为 1" }),
  revision: z.number({ error: "revision 必须是数字" }).int({ error: "revision 必须是整数" }).min(0, {
    error: "revision 必须 >= 0",
  }),
  undo: z.array(historyEntrySchema).max(MAX_HISTORY),
  redo: z.array(historyEntrySchema).max(MAX_HISTORY),
});

export function createEmptyHistory(revision: number): SmartHomeHistoryFile {
  return { schemaVersion: 1, revision, undo: [], redo: [] };
}

export function summarizeHistory(
  history: SmartHomeHistoryFile,
  structuralRevision: number,
): SmartHomeHistorySummary {
  const undoEntry = history.undo.at(-1);
  const redoEntry = history.redo.at(-1);
  return {
    structuralRevision,
    canUndo: history.undo.length > 0,
    canRedo: history.redo.length > 0,
    ...(undoEntry ? { undoLabel: undoEntry.label } : {}),
    ...(redoEntry ? { redoLabel: redoEntry.label } : {}),
  };
}

export function parseHistoryFile(
  raw: unknown,
  structuralRevision: number,
): ParsedSmartHomeHistoryFile | null {
  const parsed = smartHomeHistoryFileSchema.safeParse(raw);
  if (!parsed.success) return null;
  if (parsed.data.revision !== structuralRevision) return null;
  return { ok: true, history: parsed.data };
}

export async function loadHistoryFile(
  file: string,
  structuralRevision: number,
): Promise<SmartHomeHistoryFile> {
  try {
    const raw = JSON.parse(await readFile(file, "utf8")) as unknown;
    const parsed = parseHistoryFile(raw, structuralRevision);
    if (parsed) return parsed.history;
  } catch {
    // 文件缺失或损坏：丢弃历史
  }
  return createEmptyHistory(structuralRevision);
}

export function createHistoryEntry(
  op: StructuralOp,
  label: string,
  at: number = Date.now(),
): SmartHomeHistoryEntry {
  return {
    id: randomUUID(),
    label,
    at,
    do: op,
    undo: invertOp(op),
  };
}

export function invertOp(op: StructuralOp): StructuralOp {
  switch (op.kind) {
    case "addDevice":
      return { kind: "removeDevice", device: structuredClone(op.device) };
    case "removeDevice":
      return { kind: "addDevice", device: structuredClone(op.device) };
    case "updateDevice":
      return {
        kind: "updateDevice",
        deviceId: op.deviceId,
        before: structuredClone(op.after),
        after: structuredClone(op.before),
      };
    case "addRoom":
      return { kind: "removeRoom", room: structuredClone(op.room) };
    case "removeRoom":
      return { kind: "addRoom", room: structuredClone(op.room) };
    case "updateRoom":
      return {
        kind: "updateRoom",
        roomId: op.roomId,
        before: structuredClone(op.after),
        after: structuredClone(op.before),
        deviceMoves: op.deviceMoves.map((move) => ({
          deviceId: move.deviceId,
          from: [...move.to] as WorldPosition,
          to: [...move.from] as WorldPosition,
        })),
      };
  }
}

export type ApplyOpResult =
  | { ok: true; state: SmartHomeState }
  | { ok: false; message: string };

function ceilHalf(value: number): number {
  return Math.min(60, Math.ceil(value * 2 - 1e-9) / 2);
}

/** 纯函数：基于 state 克隆并应用一个结构操作（始终按 op 的目标状态应用）。 */
export function applyStructuralOp(state: SmartHomeState, op: StructuralOp): ApplyOpResult {
  const draft = structuredClone(state);
  switch (op.kind) {
    case "addDevice": {
      if (draft.devices.some((device) => device.id === op.device.id)) {
        return { ok: false, message: `设备 id 已存在：${op.device.id}` };
      }
      if (draft.devices.length >= MAX_DEVICES) {
        return { ok: false, message: `设备数量已达上限（${MAX_DEVICES} 台）` };
      }
      draft.devices.push(structuredClone(op.device));
      break;
    }
    case "removeDevice": {
      const index = draft.devices.findIndex((device) => device.id === op.device.id);
      if (index < 0) return { ok: false, message: `未找到设备「${op.device.id}」` };
      draft.devices.splice(index, 1);
      break;
    }
    case "updateDevice": {
      const device = draft.devices.find((item) => item.id === op.deviceId);
      if (!device) return { ok: false, message: `未找到设备「${op.deviceId}」` };
      device.name = op.after.name;
      device.roomId = op.after.roomId;
      device.worldPosition = [...op.after.worldPosition] as WorldPosition;
      device.mount = op.after.mount;
      break;
    }
    case "addRoom": {
      if (draft.layout.rooms.some((room) => room.id === op.room.id)) {
        return { ok: false, message: `房间 id 已存在：${op.room.id}` };
      }
      if (draft.layout.rooms.length >= MAX_ROOMS) {
        return { ok: false, message: `房间数量已达上限（${MAX_ROOMS} 间）` };
      }
      draft.layout.rooms.push(structuredClone(op.room));
      const neededWidth = ceilHalf(op.room.x + op.room.width);
      const neededDepth = ceilHalf(op.room.z + op.room.depth);
      if (neededWidth > draft.layout.width) draft.layout.width = neededWidth;
      if (neededDepth > draft.layout.depth) draft.layout.depth = neededDepth;
      break;
    }
    case "removeRoom": {
      const roomsBefore = draft.layout.rooms;
      const oldMaxX = roomsBefore.reduce((max, room) => Math.max(max, room.x + room.width), 0);
      const oldMaxZ = roomsBefore.reduce((max, room) => Math.max(max, room.z + room.depth), 0);
      const oldFitWidth = ceilHalf(oldMaxX);
      const oldFitDepth = ceilHalf(oldMaxZ);
      const index = roomsBefore.findIndex((room) => room.id === op.room.id);
      if (index < 0) return { ok: false, message: `未找到房间「${op.room.id}」` };
      roomsBefore.splice(index, 1);
      const remainingMaxX = roomsBefore.reduce((max, room) => Math.max(max, room.x + room.width), 0);
      const remainingMaxZ = roomsBefore.reduce((max, room) => Math.max(max, room.z + room.depth), 0);
      if (draft.layout.width <= oldFitWidth + 1e-9) {
        draft.layout.width = Math.max(5, ceilHalf(remainingMaxX));
      }
      if (draft.layout.depth <= oldFitDepth + 1e-9) {
        draft.layout.depth = Math.max(5, ceilHalf(remainingMaxZ));
      }
      break;
    }
    case "updateRoom": {
      const room = draft.layout.rooms.find((item) => item.id === op.roomId);
      if (!room) return { ok: false, message: `未找到房间「${op.roomId}」` };
      const geometryChanged =
        op.before.x !== op.after.x ||
        op.before.z !== op.after.z ||
        op.before.width !== op.after.width ||
        op.before.depth !== op.after.depth;
      room.name = op.after.name;
      if (op.after.color === undefined) delete room.color;
      else room.color = op.after.color;
      room.x = op.after.x;
      room.z = op.after.z;
      room.width = op.after.width;
      room.depth = op.after.depth;
      for (const move of op.deviceMoves) {
        const device = draft.devices.find((item) => item.id === move.deviceId);
        if (!device) return { ok: false, message: `未找到设备「${move.deviceId}」` };
        device.worldPosition = [...move.to] as WorldPosition;
      }
      if (geometryChanged) {
        const others = draft.layout.rooms.filter((item) => item.id !== op.roomId);
        const otherMaxX = others.reduce((max, item) => Math.max(max, item.x + item.width), 0);
        const otherMaxZ = others.reduce((max, item) => Math.max(max, item.z + item.depth), 0);
        const oldMaxX = Math.max(op.before.x + op.before.width, otherMaxX);
        const oldMaxZ = Math.max(op.before.z + op.before.depth, otherMaxZ);
        const newMaxX = Math.max(op.after.x + op.after.width, otherMaxX);
        const newMaxZ = Math.max(op.after.z + op.after.depth, otherMaxZ);
        const oldFitWidth = ceilHalf(oldMaxX);
        const oldFitDepth = ceilHalf(oldMaxZ);
        if (draft.layout.width > oldFitWidth + 1e-9) {
          const needed = ceilHalf(newMaxX);
          if (needed > draft.layout.width) draft.layout.width = needed;
        } else {
          draft.layout.width = Math.max(5, ceilHalf(newMaxX));
        }
        if (draft.layout.depth > oldFitDepth + 1e-9) {
          const needed = ceilHalf(newMaxZ);
          if (needed > draft.layout.depth) draft.layout.depth = needed;
        } else {
          draft.layout.depth = Math.max(5, ceilHalf(newMaxZ));
        }
      }
      break;
    }
  }
  const violations = checkLayoutInvariants(draft.layout, draft.devices);
  if (violations.length > 0) {
    return { ok: false, message: violations[0] ?? "布局约束校验失败" };
  }
  return { ok: true, state: draft };
}
