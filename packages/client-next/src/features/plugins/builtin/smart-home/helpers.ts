/** 智能家居 UI 的纯函数工具：色温、设备摘要、布局几何与数据清洗。 */
import type {
  SmartHomeAcMode,
  SmartHomeDevice,
  SmartHomeDevicePatch,
  SmartHomeDeviceType,
  SmartHomeFurniture,
  SmartHomeLayout,
  SmartHomeLightDevice,
  SmartHomeMount,
  SmartHomeRoom,
  SmartHomeState,
} from "@hl/contracts";

/** 地面完成面高度（房间地板顶面 / 家具与设备落位基准）。 */
export const FLOOR_Y = 0.02;

export const DEVICE_TYPE_LABEL: Record<SmartHomeDeviceType, string> = {
  light: "灯光",
  plug: "插座",
  ac: "空调",
  curtain: "窗帘",
};

export const AC_MODES: readonly SmartHomeAcMode[] = ["cool", "heat", "fan", "auto"];

export const AC_MODE_LABEL: Record<SmartHomeAcMode, string> = {
  cool: "制冷",
  heat: "制热",
  fan: "送风",
  auto: "自动",
};

export const AC_MODE_COLOR: Record<SmartHomeAcMode, string> = {
  cool: "#67c7f2",
  heat: "#f59e6b",
  fan: "#7fd6b0",
  auto: "#c4a7f5",
};

/** 房间缺省配色（与后端默认调色板一致）。 */
export const ROOM_PALETTE: readonly string[] = [
  "#FFE8D6",
  "#E3F2FD",
  "#F3E5F5",
  "#DDF5E3",
  "#FFF3CD",
  "#D9F4F2",
  "#FFE0E8",
  "#EDF2D8",
];

/** 结构编辑版本冲突时的统一提示（store 弹 toast，调用方据此避免重复提示）。 */
export const VERSION_CONFLICT_MESSAGE = "布局已被其它操作修改，已刷新";

export const COLOR_TEMP_MIN = 2700;
export const COLOR_TEMP_MAX = 6500;
export const BRIGHTNESS_MIN = 0;
export const BRIGHTNESS_MAX = 100;
export const AC_TEMP_MIN = 16;
export const AC_TEMP_MAX = 30;
export const CURTAIN_POSITION_MIN = 0;
export const CURTAIN_POSITION_MAX = 100;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "操作失败，请稍后重试";
}

/* ------------------------------ 色温 ------------------------------ */

function mixRgb(a: readonly [number, number, number], b: readonly [number, number, number], t: number): [number, number, number] {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

/**
 * 色温 → sRGB（0–255）：2700K 暖橙黄，4000K 中性暖白，6500K 冷白。
 */
export function colorTempToRgb(kelvin: number): [number, number, number] {
  const safe = Number.isFinite(kelvin) ? kelvin : 4000;
  const t = clamp((safe - COLOR_TEMP_MIN) / (COLOR_TEMP_MAX - COLOR_TEMP_MIN), 0, 1);
  const warm: [number, number, number] = [255, 166, 87];
  const mid: [number, number, number] = [255, 214, 170];
  const cool: [number, number, number] = [206, 226, 255];
  if (t < 0.5) return mixRgb(warm, mid, t * 2);
  return mixRgb(mid, cool, (t - 0.5) * 2);
}

export function rgbToHex(rgb: readonly [number, number, number]): string {
  const hex = (n: number) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, "0");
  return `#${hex(rgb[0])}${hex(rgb[1])}${hex(rgb[2])}`;
}

export function colorTempToHex(kelvin: number): string {
  return rgbToHex(colorTempToRgb(kelvin));
}

export function colorTempToCss(kelvin: number): string {
  return colorTempToHex(kelvin);
}

export function colorTempLabel(kelvin: number): string {
  if (kelvin <= 3400) return "暖光";
  if (kelvin <= 4600) return "中性光";
  return "冷光";
}

/* ------------------------------ 设备摘要 ------------------------------ */

export function deviceIsActive(device: SmartHomeDevice): boolean {
  return device.on;
}

/** 左侧列表里的状态摘要，例如「开 · 80%」「24℃ 制冷」「关」。 */
export function deviceSummary(device: SmartHomeDevice): string {
  switch (device.type) {
    case "light":
      return device.on ? `开 · ${Math.round(device.brightness)}%` : "关";
    case "plug":
      return device.on ? "开" : "关";
    case "ac":
      return device.on ? `${Math.round(device.targetTemp)}℃ ${AC_MODE_LABEL[device.mode]}` : "关";
    case "curtain":
      return device.on ? `开合 ${Math.round(device.position)}%` : `关 · ${Math.round(device.position)}%`;
  }
}

/** 按设备类型生成只含合法字段的补丁（用于滑块 / 按钮回调，保证类型收敛）。 */
export function applyDevicePatch(device: SmartHomeDevice, patch: SmartHomeDevicePatch): SmartHomeDevice {
  switch (device.type) {
    case "light": {
      const next: SmartHomeLightDevice = { ...device };
      if (typeof patch.on === "boolean") next.on = patch.on;
      if (typeof patch.brightness === "number" && Number.isFinite(patch.brightness)) {
        next.brightness = Math.round(clamp(patch.brightness, BRIGHTNESS_MIN, BRIGHTNESS_MAX));
      }
      if (typeof patch.colorTempK === "number" && Number.isFinite(patch.colorTempK)) {
        next.colorTempK = Math.round(clamp(patch.colorTempK, COLOR_TEMP_MIN, COLOR_TEMP_MAX));
      }
      return next;
    }
    case "plug": {
      return typeof patch.on === "boolean" ? { ...device, on: patch.on } : device;
    }
    case "ac": {
      const next = { ...device };
      if (typeof patch.on === "boolean") next.on = patch.on;
      if (typeof patch.targetTemp === "number" && Number.isFinite(patch.targetTemp)) {
        next.targetTemp = Math.round(clamp(patch.targetTemp, AC_TEMP_MIN, AC_TEMP_MAX));
      }
      if (typeof patch.mode === "string" && (AC_MODES as readonly string[]).includes(patch.mode)) {
        next.mode = patch.mode;
      }
      return next;
    }
    case "curtain": {
      const next = { ...device };
      if (typeof patch.on === "boolean") next.on = patch.on;
      if (typeof patch.position === "number" && Number.isFinite(patch.position)) {
        next.position = Math.round(clamp(patch.position, CURTAIN_POSITION_MIN, CURTAIN_POSITION_MAX));
      }
      return next;
    }
  }
}

function sameDeviceState(a: SmartHomeDevice, b: SmartHomeDevice): boolean {
  if (a === b) return true;
  if (a.type !== b.type || a.id !== b.id || a.name !== b.name || a.roomId !== b.roomId || a.mount !== b.mount) {
    return false;
  }
  if (
    a.worldPosition[0] !== b.worldPosition[0] ||
    a.worldPosition[1] !== b.worldPosition[1] ||
    a.worldPosition[2] !== b.worldPosition[2]
  ) {
    return false;
  }
  switch (a.type) {
    case "light":
      return b.type === "light" && a.on === b.on && a.brightness === b.brightness && a.colorTempK === b.colorTempK;
    case "plug":
      return b.type === "plug" && a.on === b.on;
    case "ac":
      return b.type === "ac" && a.on === b.on && a.targetTemp === b.targetTemp && a.mode === b.mode;
    case "curtain":
      return b.type === "curtain" && a.on === b.on && a.position === b.position;
  }
}

/** 按 id 幂等替换 / 追加设备；状态未变化时返回原数组以减少重渲染。 */
export function upsertDevice(devices: SmartHomeDevice[], device: SmartHomeDevice): SmartHomeDevice[] {
  const index = devices.findIndex((item) => item.id === device.id);
  if (index === -1) return [...devices, device];
  if (sameDeviceState(devices[index], device)) return devices;
  const next = devices.slice();
  next[index] = device;
  return next;
}

/* ------------------------------ 数据清洗 ------------------------------ */

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function str(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value : fallback;
}

function isSafeColor(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const color = value.trim();
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color) || /^(?:rgb|hsl)a?\(/i.test(color);
}

const FURNITURE_KINDS: ReadonlySet<string> = new Set([
  "sofa",
  "table",
  "bed",
  "desk",
  "counter",
  "fridge",
  "toilet",
  "sink",
  "wardrobe",
  "tv",
  "rug",
]);

const MOUNTS: ReadonlySet<string> = new Set(["ceiling", "wall", "floor"]);

function sanitizeFurniture(raw: unknown): SmartHomeFurniture | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<SmartHomeFurniture>;
  if (typeof item.kind !== "string" || !FURNITURE_KINDS.has(item.kind)) return null;
  return {
    kind: item.kind as SmartHomeFurniture["kind"],
    x: num(item.x, 0),
    z: num(item.z, 0),
    width: Math.max(num(item.width, 0.6), 0.05),
    depth: Math.max(num(item.depth, 0.6), 0.05),
    height: typeof item.height === "number" && Number.isFinite(item.height) && item.height > 0 ? item.height : undefined,
    rotation: typeof item.rotation === "number" && Number.isFinite(item.rotation) ? item.rotation : undefined,
  };
}

export function sanitizeLayout(raw: unknown): SmartHomeLayout | null {
  if (!raw || typeof raw !== "object") return null;
  const layout = raw as Partial<SmartHomeLayout>;
  const width = num(layout.width, 0);
  const depth = num(layout.depth, 0);
  if (width <= 0 || depth <= 0) return null;
  const wallHeight = num(layout.wallHeight, 2.8) > 0 ? num(layout.wallHeight, 2.8) : 2.8;
  const roomsRaw: unknown[] = Array.isArray(layout.rooms) ? layout.rooms : [];
  const rooms: SmartHomeRoom[] = [];
  const usedIds = new Set<string>();
  roomsRaw.forEach((roomRaw, index) => {
    if (!roomRaw || typeof roomRaw !== "object") return;
    const room = roomRaw as Partial<SmartHomeRoom>;
    const roomWidth = num(room.width, 0);
    const roomDepth = num(room.depth, 0);
    if (roomWidth <= 0 || roomDepth <= 0) return;
    const baseId = str(room.id, `room-${index + 1}`);
    let id = baseId;
    let suffix = 1;
    while (usedIds.has(id)) {
      suffix += 1;
      id = `${baseId}-${suffix}`;
    }
    usedIds.add(id);
    const furnitureRaw: unknown[] = Array.isArray(room.furniture) ? room.furniture : [];
    rooms.push({
      id,
      name: str(room.name, `房间 ${index + 1}`),
      x: num(room.x, 0),
      z: num(room.z, 0),
      width: roomWidth,
      depth: roomDepth,
      color: isSafeColor(room.color) ? room.color.trim() : undefined,
      furniture: furnitureRaw
        .map(sanitizeFurniture)
        .filter((item): item is SmartHomeFurniture => item !== null),
    });
  });
  return { width, depth, wallHeight, rooms };
}

/** 清洗单个设备（getState 与 device.changed 事件共用），非法数据返回 null。 */
export function sanitizeDevice(raw: unknown, fallbackRoomId: string): SmartHomeDevice | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;
  const id = typeof d.id === "string" && d.id.length > 0 ? d.id : null;
  const type = d.type;
  if (!id || (type !== "light" && type !== "plug" && type !== "ac" && type !== "curtain")) return null;
  const rawPosition = Array.isArray(d.position) && d.position.length === 3 ? d.position : null;
  // 兼容旧字段名：优先读取 worldPosition
  const rawWorld = Array.isArray(d.worldPosition) && d.worldPosition.length === 3 ? d.worldPosition : rawPosition;
  const worldPosition: [number, number, number] = rawWorld
    ? [num(rawWorld[0], NaN), num(rawWorld[1], NaN), num(rawWorld[2], NaN)]
    : [NaN, NaN, NaN];
  const mount: SmartHomeMount =
    typeof d.mount === "string" && MOUNTS.has(d.mount) ? (d.mount as SmartHomeMount) : "ceiling";
  const base = {
    id,
    name: str(d.name, id),
    roomId: str(d.roomId, fallbackRoomId),
    worldPosition,
    mount,
  };
  const on = typeof d.on === "boolean" ? d.on : false;
  switch (type) {
    case "light":
      return {
        ...base,
        type: "light",
        on,
        brightness: Math.round(clamp(num(d.brightness, 80), BRIGHTNESS_MIN, BRIGHTNESS_MAX)),
        colorTempK: Math.round(clamp(num(d.colorTempK, 4000), COLOR_TEMP_MIN, COLOR_TEMP_MAX)),
      };
    case "plug":
      return { ...base, type: "plug", on };
    case "ac": {
      const mode: SmartHomeAcMode =
        typeof d.mode === "string" && (AC_MODES as readonly string[]).includes(d.mode) ? (d.mode as SmartHomeAcMode) : "cool";
      return {
        ...base,
        type: "ac",
        on,
        targetTemp: Math.round(clamp(num(d.targetTemp, 24), AC_TEMP_MIN, AC_TEMP_MAX)),
        mode,
      };
    }
    case "curtain":
      return {
        ...base,
        type: "curtain",
        on,
        position: Math.round(clamp(num(d.position, 0), CURTAIN_POSITION_MIN, CURTAIN_POSITION_MAX)),
      };
  }
}

export function sanitizeState(raw: unknown): SmartHomeState | null {
  if (!raw || typeof raw !== "object") return null;
  const state = raw as Partial<SmartHomeState>;
  const layout = sanitizeLayout(state.layout);
  if (!layout) return null;
  const fallbackRoomId = layout.rooms[0]?.id ?? "";
  const devicesRaw: unknown[] = Array.isArray(state.devices) ? state.devices : [];
  const devices: SmartHomeDevice[] = [];
  const seen = new Set<string>();
  for (const item of devicesRaw) {
    const device = sanitizeDevice(item, fallbackRoomId);
    if (!device || seen.has(device.id)) continue;
    seen.add(device.id);
    devices.push(device);
  }
  const next: SmartHomeState = {
    version: num(state.version, 0),
    structuralRevision: Math.max(0, Math.floor(num(state.structuralRevision, 0))),
    layout,
    devices,
    updatedAt: num(state.updatedAt, 0),
  };
  const schemaVersion = num(state.schemaVersion, NaN);
  if (Number.isFinite(schemaVersion)) next.schemaVersion = schemaVersion;
  return next;
}

/* ------------------------------ 布局几何 ------------------------------ */

export function roomColor(room: SmartHomeRoom, index: number): string {
  if (isSafeColor(room.color)) return room.color.trim();
  return ROOM_PALETTE[((index % ROOM_PALETTE.length) + ROOM_PALETTE.length) % ROOM_PALETTE.length];
}

/** 剖切墙高度：按层高比例取 1.0–1.35m，保证不遮挡室内。 */
export function wallCutHeight(wallHeight: number): number {
  const base = Number.isFinite(wallHeight) && wallHeight > 0 ? wallHeight : 2.8;
  return clamp(base * 0.42, 0.95, 1.35);
}

export interface WallSegment {
  /** "x"：沿 X 轴的横墙（固定 z）；"z"：沿 Z 轴的纵墙（固定 x）。 */
  axis: "x" | "z";
  fixed: number;
  start: number;
  end: number;
}

function mergeIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
  if (intervals.length === 0) return [];
  const sorted = intervals.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [[sorted[0][0], sorted[0][1]]];
  for (let i = 1; i < sorted.length; i += 1) {
    const [start, end] = sorted[i];
    const last = merged[merged.length - 1];
    if (start <= last[1] + 0.011) {
      last[1] = Math.max(last[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

/**
 * 从房间矩形推导墙体线段：同一直线上的边去重并合并区间，
 * 这样共用墙只画一次，相邻房间共线的外墙合并为整段。
 */
export function buildWallSegments(layout: SmartHomeLayout): WallSegment[] {
  const horizontal = new Map<number, Array<[number, number]>>();
  const vertical = new Map<number, Array<[number, number]>>();
  const key = (n: number) => Math.round(n * 100) / 100;
  const push = (map: Map<number, Array<[number, number]>>, fixed: number, interval: [number, number]) => {
    const list = map.get(fixed);
    if (list) list.push(interval);
    else map.set(fixed, [interval]);
  };
  for (const room of layout.rooms) {
    const x1 = key(room.x);
    const x2 = key(room.x + room.width);
    const z1 = key(room.z);
    const z2 = key(room.z + room.depth);
    if (x2 <= x1 || z2 <= z1) continue;
    push(horizontal, z1, [x1, x2]);
    push(horizontal, z2, [x1, x2]);
    push(vertical, x1, [z1, z2]);
    push(vertical, x2, [z1, z2]);
  }
  const segments: WallSegment[] = [];
  for (const [fixed, intervals] of horizontal) {
    for (const [start, end] of mergeIntervals(intervals)) segments.push({ axis: "x", fixed, start, end });
  }
  for (const [fixed, intervals] of vertical) {
    for (const [start, end] of mergeIntervals(intervals)) segments.push({ axis: "z", fixed, start, end });
  }
  return segments;
}

/** 设备落位：优先 worldPosition；缺失 / 非有限值（含 y≤0 的挂顶、挂墙设备）按 mount 兜底。 */
export function resolveDevicePosition(
  device: SmartHomeDevice,
  room: SmartHomeRoom | undefined,
  layout: SmartHomeLayout,
): [number, number, number] {
  const raw = Array.isArray(device.worldPosition) ? device.worldPosition : [NaN, NaN, NaN];
  const roomX = room ? room.x + room.width / 2 : layout.width / 2;
  const roomZ = room ? room.z + room.depth / 2 : layout.depth / 2;
  const x = Number.isFinite(raw[0]) ? raw[0] : roomX;
  const z = Number.isFinite(raw[2]) ? raw[2] : roomZ;
  const wallH = Number.isFinite(layout.wallHeight) && layout.wallHeight > 0 ? layout.wallHeight : 2.8;
  let y = Number.isFinite(raw[1]) ? raw[1] : NaN;
  if (!Number.isFinite(y) || y <= 0.001) {
    if (device.mount === "ceiling") {
      y = Math.max(wallH - 0.12, 1.8);
    } else if (device.mount === "wall") {
      if (device.type === "curtain") y = 1.5;
      else if (device.type === "ac") y = Math.min(Math.max(wallH - 0.45, 1.8), 2.3);
      else y = 0.35;
    } else {
      y = 0.3;
    }
  }
  return [x, y, z];
}

/** 家具朝向：兼容弧度与角度（|值| > 2π 视为角度）。 */
export function furnitureRotation(rotation: number | undefined): number {
  if (typeof rotation !== "number" || !Number.isFinite(rotation)) return 0;
  if (Math.abs(rotation) > Math.PI * 2 + 0.001) return (rotation * Math.PI) / 180;
  return rotation;
}

/* ------------------------------ 编辑几何 ------------------------------ */

export interface RoomRect {
  x: number;
  z: number;
  width: number;
  depth: number;
}

/** 找到包含指定世界坐标 (x, z) 的房间（边界包含在房间内）。 */
export function findRoomAt(rooms: readonly SmartHomeRoom[], x: number, z: number): SmartHomeRoom | null {
  for (const room of rooms) {
    if (x >= room.x && x <= room.x + room.width && z >= room.z && z <= room.z + room.depth) return room;
  }
  return null;
}

/** 两个房间矩形是否重叠；边缘恰好相接不算重叠。 */
export function roomsOverlap(a: RoomRect, b: RoomRect, eps = 0.01): boolean {
  return (
    a.x < b.x + b.width - eps &&
    a.x + a.width > b.x + eps &&
    a.z < b.z + b.depth - eps &&
    a.z + a.depth > b.z + eps
  );
}

/** 将设备世界坐标 (x, z) 收敛到房间内部（保留安全边距）。 */
export function clampDeviceToRoom(room: SmartHomeRoom, pos: { x: number; z: number }, margin = 0.05): { x: number; z: number } {
  const minX = room.x + margin;
  const maxX = room.x + room.width - margin;
  const minZ = room.z + margin;
  const maxZ = room.z + room.depth - margin;
  const x = maxX < minX ? room.x + room.width / 2 : clamp(pos.x, minX, maxX);
  const z = maxZ < minZ ? room.z + room.depth / 2 : clamp(pos.z, minZ, maxZ);
  return { x, z };
}

/** 吸附到网格步长（默认 0.1m），消除浮点尾巴。 */
export function snap(value: number, step = 0.1): number {
  if (!Number.isFinite(value) || !Number.isFinite(step) || step <= 0) return value;
  return Number((Math.round(value / step) * step).toFixed(4));
}

/** 新增设备按类型的默认高度（米），并限制在墙高以内。 */
export function defaultDeviceY(type: SmartHomeDeviceType, wallHeight: number): number {
  const wall = Number.isFinite(wallHeight) && wallHeight > 0 ? wallHeight : 2.8;
  switch (type) {
    case "light":
      return clamp(wall - 0.12, 1.8, wall);
    case "plug":
      return clamp(0.35, 0.05, wall);
    case "ac":
      return clamp(Math.min(Math.max(wall - 0.45, 1.8), 2.3), 0.05, wall);
    case "curtain":
      return clamp(1.5, 0.05, wall);
  }
}

/** 在现有户型里为新房间找一个不重叠的位置；找不到时返回右侧扩展位置。 */
export function suggestRoomPlacement(layout: SmartHomeLayout, width: number, depth: number): { x: number; z: number } {
  const maxX = layout.width - width;
  const maxZ = layout.depth - depth;
  const step = 0.5;
  if (maxX >= -1e-6 && maxZ >= -1e-6 && width > 0 && depth > 0) {
    const countX = Math.floor(maxX / step + 1e-6);
    const countZ = Math.floor(maxZ / step + 1e-6);
    for (let ix = 0; ix <= countX; ix += 1) {
      for (let iz = 0; iz <= countZ; iz += 1) {
        const candidate = { x: snap(ix * step, 0.1), z: snap(iz * step, 0.1), width, depth };
        if (!layout.rooms.some((room) => roomsOverlap(candidate, room))) return { x: candidate.x, z: candidate.z };
      }
    }
  }
  return { x: layout.width, z: 0 };
}

/** 设备拖拽落点：按抓取偏移反推位置、吸附、找房间并收敛到房间内。 */
export function resolveDeviceDrop(args: {
  rooms: readonly SmartHomeRoom[];
  layout: SmartHomeLayout;
  device: SmartHomeDevice;
  point: { x: number; z: number };
  grabOffset?: { x: number; z: number };
}): { x: number; z: number; roomId: string } | null {
  const grab = args.grabOffset ?? { x: 0, z: 0 };
  const rawX = snap(args.point.x - grab.x, 0.1);
  const rawZ = snap(args.point.z - grab.z, 0.1);
  const room = findRoomAt(args.rooms, rawX, rawZ);
  if (!room) return null;
  const clamped = clampDeviceToRoom(room, { x: rawX, z: rawZ });
  return { x: clamped.x, z: clamped.z, roomId: room.id };
}

/* ------------------------------ 相机视角 ------------------------------ */

export interface ViewPose {
  target: [number, number, number];
  position: [number, number, number];
}

function safeSpan(layout: SmartHomeLayout): { w: number; d: number; span: number } {
  const w = Number.isFinite(layout.width) && layout.width > 0 ? layout.width : 10;
  const d = Number.isFinite(layout.depth) && layout.depth > 0 ? layout.depth : 8;
  return { w, d, span: Math.max(w, d, 4) };
}

/** 总览视角：从右前上方俯视整个户型中心。 */
export function computeOverviewView(layout: SmartHomeLayout): ViewPose {
  const { w, d, span } = safeSpan(layout);
  return {
    target: [w / 2, 0.35, d / 2],
    position: [w / 2 + span * 0.68, 1.2 + span * 0.92, d / 2 + span * 0.86],
  };
}

/** 房间聚焦视角。 */
export function computeRoomView(room: SmartHomeRoom): ViewPose {
  const w = Math.max(Number.isFinite(room.width) ? room.width : 4, 1);
  const d = Math.max(Number.isFinite(room.depth) ? room.depth : 4, 1);
  const radius = Math.max(w, d, 2.6);
  const cx = room.x + room.width / 2;
  const cz = room.z + room.depth / 2;
  return {
    target: [cx, 0.3, cz],
    position: [cx + radius * 0.55, clamp(radius * 1.15 + 1.4, 4.2, 14), cz + radius * 1.05],
  };
}

/** 俯视视角：正上方垂直向下看整个户型。 */
export function computeTopView(layout: SmartHomeLayout): ViewPose {
  const { w, d } = safeSpan(layout);
  return {
    target: [w / 2, 0.35, d / 2],
    position: [w / 2, Math.max(w, d) * 1.35, d / 2 + 0.01],
  };
}

/* ------------------------------ WebGL 检测 ------------------------------ */

export function detectWebGLSupport(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  const win = window as Window & { WebGLRenderingContext?: unknown };
  if (!win.WebGLRenderingContext) return false;
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    if (!gl) return false;
    const lose = gl.getExtension("WEBGL_lose_context");
    lose?.loseContext();
    return true;
  } catch {
    return false;
  }
}
