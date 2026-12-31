import type {
  SmartHomeDevice,
  SmartHomeLayout,
  SmartHomeRoom,
} from "@hl/contracts";
import { DEVICE_LIMITS, ROOM_LIMITS } from "./schemas.ts";

export type WorldPosition = [number, number, number];

export function round2(value: number): number {
  const rounded = Math.round((value + Number.EPSILON) * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function snap(value: number, step = 0.1): number {
  const snapped = Math.round(value / step) * step;
  return Number(snapped.toFixed(6));
}

export function roomsOverlap(a: SmartHomeRoom, b: SmartHomeRoom, eps = 0.01): boolean {
  const overlapX = a.x < b.x + b.width - eps && b.x < a.x + a.width - eps;
  const overlapZ = a.z < b.z + b.depth - eps && b.z < a.z + a.depth - eps;
  return overlapX && overlapZ;
}

export function roomContainsPoint(room: SmartHomeRoom, x: number, z: number, eps = 0.05): boolean {
  return (
    x >= room.x - eps &&
    x <= room.x + room.width + eps &&
    z >= room.z - eps &&
    z <= room.z + room.depth + eps
  );
}

export function roomContainsPointStrict(
  room: SmartHomeRoom,
  x: number,
  z: number,
  eps = 1e-6,
): boolean {
  return (
    x >= room.x - eps &&
    x <= room.x + room.width + eps &&
    z >= room.z - eps &&
    z <= room.z + room.depth + eps
  );
}

export function findRoomAt(
  rooms: readonly SmartHomeRoom[],
  x: number,
  z: number,
  eps = 0.05,
): SmartHomeRoom | undefined {
  return rooms.find((room) => roomContainsPoint(room, x, z, eps));
}

export function clampValue(value: number, min: number, max: number): number {
  if (max < min) return round2((min + max) / 2);
  return round2(Math.min(max, Math.max(min, value)));
}

export function clampDeviceToRoom(
  room: SmartHomeRoom,
  position: WorldPosition,
  wallHeight = 2.8,
  margin = 0.05,
): WorldPosition {
  const [x, y, z] = position;
  const minX = room.x + margin;
  const maxX = room.x + room.width - margin;
  const minZ = room.z + margin;
  const maxZ = room.z + room.depth - margin;
  const clampedX = maxX < minX ? room.x + room.width / 2 : clampValue(x, minX, maxX);
  const clampedZ = maxZ < minZ ? room.z + room.depth / 2 : clampValue(z, minZ, maxZ);
  const clampedY = clampValue(y, DEVICE_LIMITS.yMin, wallHeight + DEVICE_LIMITS.yMaxOverWall);
  return [clampedX, clampedY, clampedZ];
}

/** 检查户型/设备不变量；返回中文违规列表，空数组表示合法。 */
export function checkLayoutInvariants(
  layout: SmartHomeLayout,
  devices: readonly SmartHomeDevice[] = [],
): string[] {
  const violations: string[] = [];
  const eps = 1e-6;
  if (!Number.isFinite(layout.width) || layout.width < 5 || layout.width > ROOM_LIMITS.layoutMax) {
    violations.push(`户型宽度不合法：${String(layout.width)}`);
  }
  if (!Number.isFinite(layout.depth) || layout.depth < 5 || layout.depth > ROOM_LIMITS.layoutMax) {
    violations.push(`户型深度不合法：${String(layout.depth)}`);
  }
  if (!Number.isFinite(layout.wallHeight) || layout.wallHeight < 2 || layout.wallHeight > 6) {
    violations.push(`墙高不合法：${String(layout.wallHeight)}`);
  }

  const roomIds = new Set<string>();
  for (const room of layout.rooms) {
    if (roomIds.has(room.id)) violations.push(`房间 id 重复：${room.id}`);
    roomIds.add(room.id);
    if (
      !Number.isFinite(room.x) ||
      !Number.isFinite(room.z) ||
      !Number.isFinite(room.width) ||
      !Number.isFinite(room.depth) ||
      room.width <= 0 ||
      room.depth <= 0
    ) {
      violations.push(`房间「${room.name}」尺寸不合法`);
      continue;
    }
    if (room.x < -eps || room.z < -eps) {
      violations.push(`房间「${room.name}」越出户型范围`);
    }
    if (room.x + room.width > layout.width + eps || room.z + room.depth > layout.depth + eps) {
      violations.push(`房间「${room.name}」越出户型范围`);
    }
  }

  for (let i = 0; i < layout.rooms.length; i += 1) {
    for (let j = i + 1; j < layout.rooms.length; j += 1) {
      const a = layout.rooms[i]!;
      const b = layout.rooms[j]!;
      if (roomsOverlap(a, b)) {
        violations.push(`房间「${a.name}」与「${b.name}」重叠`);
      }
    }
  }

  const deviceIds = new Set<string>();
  const roomById = new Map(layout.rooms.map((room) => [room.id, room]));
  for (const device of devices) {
    if (deviceIds.has(device.id)) violations.push(`设备 id 重复：${device.id}`);
    deviceIds.add(device.id);
    const room = roomById.get(device.roomId);
    if (!room) {
      violations.push(`设备「${device.name}」引用了不存在的房间：${device.roomId}`);
      continue;
    }
    const [x, y, z] = device.worldPosition;
    if (![x, y, z].every((coord) => typeof coord === "number" && Number.isFinite(coord))) {
      violations.push(`设备「${device.name}」坐标不是有限数字`);
      continue;
    }
    if (!roomContainsPoint(room, x, z, 0.05)) {
      violations.push(`设备「${device.name}」位置不在房间「${room.name}」内`);
    }
    if (y < -eps || y > layout.wallHeight + DEVICE_LIMITS.yMaxOverWall + eps) {
      violations.push(`设备「${device.name}」高度越界`);
    }
  }

  return violations;
}

export function isValidSmartHomeLayout(
  layout: SmartHomeLayout,
  devices: readonly SmartHomeDevice[] = [],
): boolean {
  return checkLayoutInvariants(layout, devices).length === 0;
}
