import type {
  SmartHomeDevice,
  SmartHomeDeviceEditPatch,
  SmartHomeDeviceType,
  SmartHomeMount,
  SmartHomeRoom,
  SmartHomeRoomPatch,
  SmartHomeState,
  SmartHomeStateChangedReason,
} from "@hl/contracts";
import { failure, type SmartHomeFailure } from "./errors.ts";
import type { DeviceMove, DeviceMetaSnapshot, RoomSnapshot, StructuralOp } from "./history.ts";
import {
  clampDeviceToRoom,
  clampValue,
  findRoomAt,
  roomContainsPointStrict,
  roomsOverlap,
  round2,
  type WorldPosition,
} from "./layout.ts";
import {
  DEVICE_DEFAULT_HEIGHTS,
  DEVICE_DEFAULT_MOUNTS,
  DEVICE_LABELS,
  DEVICE_LIMITS,
  MAX_DEVICES,
  MAX_ROOMS,
  ROOM_PALETTE,
  defaultDeviceState,
} from "./schemas.ts";

export type StructuralEntity = {
  kind: "device" | "room";
  id: string;
  action: "added" | "updated" | "removed";
};

export interface StructuralPlan<T> {
  op: StructuralOp;
  label: string;
  reason: SmartHomeStateChangedReason;
  entity: StructuralEntity;
  value: T;
}

export type PlanOutcome<T> = { ok: true; plan: StructuralPlan<T> } | SmartHomeFailure;

function okPlan<T>(
  op: StructuralOp,
  label: string,
  reason: SmartHomeStateChangedReason,
  entity: StructuralEntity,
  value: T,
): PlanOutcome<T> {
  return { ok: true, plan: { op, label, reason, entity, value } };
}

function clonePosition(position: WorldPosition): WorldPosition {
  return [position[0], position[1], position[2]];
}

function defaultYFor(type: SmartHomeDeviceType, wallHeight: number): number {
  return round2(Math.min(DEVICE_DEFAULT_HEIGHTS[type], wallHeight - 0.25));
}

function deriveMount(
  type: SmartHomeDeviceType,
  y: number,
  wallHeight: number,
): SmartHomeMount {
  if (y < DEVICE_LIMITS.floorThreshold && (type === "plug" || type === "light")) {
    return "floor";
  }
  if (type === "light") {
    return y >= wallHeight - 0.45 ? "ceiling" : "wall";
  }
  return DEVICE_DEFAULT_MOUNTS[type];
}

function validateHeight(
  y: number,
  wallHeight: number,
): SmartHomeFailure | null {
  const min = DEVICE_LIMITS.yMin;
  const max = round2(wallHeight + DEVICE_LIMITS.yMaxOverWall);
  if (!Number.isFinite(y) || y < min || y > max) {
    return failure("SMART_HOME_INVALID_PATCH", `设备高度需在 ${min}–${max}m 之间，收到 ${String(y)}`);
  }
  return null;
}

function nextDeviceId(
  state: SmartHomeState,
  roomId: string,
  type: SmartHomeDeviceType,
): { id: string; n: number } {
  const existing = new Set(state.devices.map((device) => device.id));
  let n = 1;
  while (existing.has(`${roomId}.${type}-${n}`)) n += 1;
  return { id: `${roomId}.${type}-${n}`, n };
}

function nextRoomId(state: SmartHomeState): string {
  const existing = new Set(state.layout.rooms.map((room) => room.id));
  let n = 1;
  while (existing.has(`room-${n}`)) n += 1;
  return `room-${n}`;
}

function deviceNameFor(room: SmartHomeRoom, type: SmartHomeDeviceType, n: number): string {
  return `${room.name}${DEVICE_LABELS[type]}${n > 1 ? ` ${n}` : ""}`;
}

export interface PlannedAddDeviceInput {
  roomId: string;
  type: SmartHomeDeviceType;
  name?: string;
  worldPosition?: WorldPosition;
}

export function planAddDevice(
  state: SmartHomeState,
  input: PlannedAddDeviceInput,
): PlanOutcome<SmartHomeDevice> {
  const room = state.layout.rooms.find((item) => item.id === input.roomId);
  if (!room) {
    return failure("SMART_HOME_ROOM_NOT_FOUND", `未找到房间「${input.roomId}」`);
  }
  if (state.devices.length >= MAX_DEVICES) {
    return failure("SMART_HOME_LIMIT_EXCEEDED", `设备数量已达上限（最多 ${MAX_DEVICES} 台）`);
  }

  const wallHeight = state.layout.wallHeight;
  let position: WorldPosition;
  if (input.worldPosition) {
    const [rawX, rawY, rawZ] = input.worldPosition;
    if (!roomContainsPointStrict(room, rawX, rawZ)) {
      return failure("SMART_HOME_INVALID_PATCH", `设备位置必须在房间「${room.name}」内`);
    }
    const heightError = validateHeight(rawY, wallHeight);
    if (heightError) return heightError;
    position = [round2(rawX), round2(rawY), round2(rawZ)];
  } else {
    position = [
      round2(room.x + room.width / 2),
      defaultYFor(input.type, wallHeight),
      round2(room.z + room.depth / 2),
    ];
  }

  const { id, n } = nextDeviceId(state, room.id, input.type);
  const name = input.name?.trim() || deviceNameFor(room, input.type, n);
  const mount = deriveMount(input.type, position[1], wallHeight);
  const device = {
    id,
    name,
    roomId: room.id,
    type: input.type,
    worldPosition: position,
    mount,
    ...defaultDeviceState(input.type),
  } as SmartHomeDevice;

  return okPlan(
    { kind: "addDevice", device: structuredClone(device) },
    `添加设备「${device.name}」`,
    "addDevice",
    { kind: "device", id: device.id, action: "added" },
    device,
  );
}

function samePosition(a: WorldPosition, b: WorldPosition): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

export function planUpdateDevice(
  state: SmartHomeState,
  deviceId: string,
  patch: SmartHomeDeviceEditPatch,
): PlanOutcome<SmartHomeDevice> {
  const existing = state.devices.find((device) => device.id === deviceId);
  if (!existing) {
    return failure("SMART_HOME_DEVICE_NOT_FOUND", `未找到设备「${deviceId}」，请先调用 smart_home_list_devices 查看可用设备`);
  }
  const rooms = state.layout.rooms;
  const wallHeight = state.layout.wallHeight;

  const existingRoom = rooms.find((room) => room.id === existing.roomId);
  if (!existingRoom) {
    return failure("SMART_HOME_ROOM_NOT_FOUND", `未找到房间「${existing.roomId}」`);
  }

  let targetRoom: SmartHomeRoom = existingRoom;
  let nextPosition: WorldPosition = clonePosition(existing.worldPosition);

  if (patch.worldPosition) {
    const [rawX, rawY, rawZ] = patch.worldPosition;
    const roomAtPoint = findRoomAt(rooms, rawX, rawZ, 1e-6);
    if (!roomAtPoint) {
      return failure("SMART_HOME_INVALID_PATCH", "设备位置必须在某个房间内");
    }
    if (patch.roomId !== undefined && patch.roomId !== roomAtPoint.id) {
      const explicit = rooms.find((room) => room.id === patch.roomId);
      if (!explicit) {
        return failure("SMART_HOME_ROOM_NOT_FOUND", `未找到房间「${patch.roomId}」`);
      }
      targetRoom = explicit;
      if (!roomContainsPointStrict(explicit, rawX, rawZ)) {
        return failure("SMART_HOME_INVALID_PATCH", `设备位置必须在房间「${explicit.name}」内`);
      }
    } else {
      targetRoom = roomAtPoint;
    }
    const heightError = validateHeight(rawY, wallHeight);
    if (heightError) return heightError;
    nextPosition = [round2(rawX), round2(rawY), round2(rawZ)];
  } else if (patch.roomId !== undefined && patch.roomId !== existing.roomId) {
    const target = rooms.find((room) => room.id === patch.roomId);
    if (!target) {
      return failure("SMART_HOME_ROOM_NOT_FOUND", `未找到房间「${patch.roomId}」`);
    }
    targetRoom = target;
    nextPosition = [
      round2(target.x + target.width / 2),
      clampValue(existing.worldPosition[1], DEVICE_LIMITS.yMin, wallHeight + DEVICE_LIMITS.yMaxOverWall),
      round2(target.z + target.depth / 2),
    ];
  }

  const before: DeviceMetaSnapshot = {
    name: existing.name,
    roomId: existing.roomId,
    worldPosition: clonePosition(existing.worldPosition),
    mount: existing.mount,
  };
  const after: DeviceMetaSnapshot = {
    name: patch.name !== undefined ? patch.name.trim() : existing.name,
    roomId: targetRoom.id,
    worldPosition: nextPosition,
    mount: patch.mount ?? existing.mount,
  };

  const nameChanged = before.name !== after.name;
  const positionChanged = !samePosition(before.worldPosition, after.worldPosition);
  const roomChanged = before.roomId !== after.roomId;
  const mountChanged = before.mount !== after.mount;
  let label: string;
  if (positionChanged && !nameChanged && !roomChanged && !mountChanged) {
    label = `移动设备「${existing.name}」`;
  } else if (nameChanged && !positionChanged && !roomChanged && !mountChanged) {
    label = `重命名设备「${existing.name}」`;
  } else {
    label = `调整设备「${existing.name}」`;
  }

  const updated = {
    ...structuredClone(existing),
    name: after.name,
    roomId: after.roomId,
    worldPosition: clonePosition(after.worldPosition),
    mount: after.mount,
  } as SmartHomeDevice;

  return okPlan(
    {
      kind: "updateDevice",
      deviceId,
      before: structuredClone(before),
      after: structuredClone(after),
    },
    label,
    "updateDevice",
    { kind: "device", id: deviceId, action: "updated" },
    updated,
  );
}

export function planRemoveDevice(
  state: SmartHomeState,
  deviceId: string,
): PlanOutcome<string> {
  const device = state.devices.find((item) => item.id === deviceId);
  if (!device) {
    return failure("SMART_HOME_DEVICE_NOT_FOUND", `未找到设备「${deviceId}」，请先调用 smart_home_list_devices 查看可用设备`);
  }
  return okPlan(
    { kind: "removeDevice", device: structuredClone(device) },
    `删除设备「${device.name}」`,
    "removeDevice",
    { kind: "device", id: device.id, action: "removed" },
    device.id,
  );
}

export interface PlannedAddRoomInput {
  name: string;
  x: number;
  z: number;
  width: number;
  depth: number;
  color?: string;
}

export function planAddRoom(
  state: SmartHomeState,
  input: PlannedAddRoomInput,
): PlanOutcome<SmartHomeRoom> {
  const rooms = state.layout.rooms;
  if (rooms.length >= MAX_ROOMS) {
    return failure("SMART_HOME_LIMIT_EXCEEDED", `房间数量已达上限（最多 ${MAX_ROOMS} 间）`);
  }
  if (input.x + input.width > 60 + 1e-9 || input.z + input.depth > 60 + 1e-9) {
    return failure(
      "SMART_HOME_INVALID_PATCH",
      `房间「${input.name}」超出户型范围（坐标与尺寸之和不能超过 60m）`,
    );
  }
  const room: SmartHomeRoom = {
    id: nextRoomId(state),
    name: input.name.trim(),
    x: input.x,
    z: input.z,
    width: input.width,
    depth: input.depth,
    color: input.color ?? ROOM_PALETTE[rooms.length % ROOM_PALETTE.length]!,
  };
  for (const other of rooms) {
    if (roomsOverlap(room, other)) {
      return failure("SMART_HOME_ROOM_OVERLAP", `房间「${room.name}」与「${other.name}」重叠`);
    }
  }
  return okPlan(
    { kind: "addRoom", room: structuredClone(room) },
    `添加房间「${room.name}」`,
    "addRoom",
    { kind: "room", id: room.id, action: "added" },
    room,
  );
}

function snapshotRoom(room: SmartHomeRoom): RoomSnapshot {
  return {
    name: room.name,
    ...(room.color !== undefined ? { color: room.color } : {}),
    x: room.x,
    z: room.z,
    width: room.width,
    depth: room.depth,
  };
}

export function planUpdateRoom(
  state: SmartHomeState,
  roomId: string,
  patch: SmartHomeRoomPatch,
): PlanOutcome<SmartHomeRoom> {
  const room = state.layout.rooms.find((item) => item.id === roomId);
  if (!room) {
    return failure("SMART_HOME_ROOM_NOT_FOUND", `未找到房间「${roomId}」`);
  }
  const before = snapshotRoom(room);
  const after: RoomSnapshot = {
    name: patch.name !== undefined ? patch.name.trim() : before.name,
    color: patch.color !== undefined ? patch.color : before.color,
    x: patch.x ?? before.x,
    z: patch.z ?? before.z,
    width: patch.width ?? before.width,
    depth: patch.depth ?? before.depth,
  };
  if (after.x + after.width > 60 + 1e-9 || after.z + after.depth > 60 + 1e-9) {
    return failure(
      "SMART_HOME_INVALID_PATCH",
      `房间「${after.name}」超出户型范围（坐标与尺寸之和不能超过 60m）`,
    );
  }

  const nextRect: SmartHomeRoom = {
    ...room,
    name: after.name,
    ...(after.color !== undefined ? { color: after.color } : {}),
    x: after.x,
    z: after.z,
    width: after.width,
    depth: after.depth,
  };
  for (const other of state.layout.rooms) {
    if (other.id === roomId) continue;
    if (roomsOverlap(nextRect, other)) {
      return failure("SMART_HOME_ROOM_OVERLAP", `房间「${nextRect.name}」与「${other.name}」重叠`);
    }
  }

  const dx = after.x - before.x;
  const dz = after.z - before.z;
  const wallHeight = state.layout.wallHeight;
  const deviceMoves: DeviceMove[] = [];
  for (const device of state.devices) {
    if (device.roomId !== roomId) continue;
    const from = clonePosition(device.worldPosition);
    const shifted: WorldPosition = [from[0] + dx, from[1], from[2] + dz];
    const clamped = clampDeviceToRoom(nextRect, shifted, wallHeight);
    if (!samePosition(from, clamped)) {
      deviceMoves.push({ deviceId: device.id, from, to: clamped });
    }
  }

  const rectGeometryChanged =
    before.x !== after.x ||
    before.z !== after.z ||
    before.width !== after.width ||
    before.depth !== after.depth;
  let label: string;
  if (before.x !== after.x || before.z !== after.z) {
    label = `移动房间「${room.name}」`;
  } else if (
    rectGeometryChanged ||
    before.name !== after.name ||
    before.color !== after.color
  ) {
    label = `调整房间「${room.name}」`;
  } else {
    label = `调整房间「${room.name}」`;
  }

  const updatedRoom: SmartHomeRoom = {
    ...structuredClone(room),
    name: after.name,
    ...(after.color !== undefined ? { color: after.color } : {}),
    x: after.x,
    z: after.z,
    width: after.width,
    depth: after.depth,
  };
  return okPlan(
    {
      kind: "updateRoom",
      roomId,
      before: structuredClone(before),
      after: structuredClone(after),
      deviceMoves,
    },
    label,
    "updateRoom",
    { kind: "room", id: roomId, action: "updated" },
    updatedRoom,
  );
}

export function planRemoveRoom(
  state: SmartHomeState,
  roomId: string,
): PlanOutcome<string> {
  const room = state.layout.rooms.find((item) => item.id === roomId);
  if (!room) {
    return failure("SMART_HOME_ROOM_NOT_FOUND", `未找到房间「${roomId}」`);
  }
  const count = state.devices.filter((device) => device.roomId === roomId).length;
  if (count > 0) {
    return failure(
      "SMART_HOME_ROOM_NOT_EMPTY",
      `房间「${room.name}」内还有 ${count} 台设备，请先移动或删除设备`,
    );
  }
  return okPlan(
    { kind: "removeRoom", room: structuredClone(room) },
    `删除房间「${room.name}」`,
    "removeRoom",
    { kind: "room", id: room.id, action: "removed" },
    room.id,
  );
}
