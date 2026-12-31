import path from "node:path";
import type {
  SmartHomeAcMode,
  SmartHomeDevice,
  SmartHomeDevicePatch,
  SmartHomeDeviceType,
  SmartHomeLayout,
  SmartHomeState,
} from "@hl/contracts";
import { PluginJsonStore, isRecord } from "@hl/plugin-sdk";

export type SmartHomeErrorCode =
  | "SMART_HOME_INVALID_ARGS"
  | "SMART_HOME_INVALID_PATCH"
  | "SMART_HOME_DEVICE_NOT_FOUND";

export type SmartHomeApplyResult =
  | { ok: true; device: SmartHomeDevice }
  | { ok: false; code: SmartHomeErrorCode; message: string };

export interface SmartHomeListFilter {
  room?: string;
  type?: SmartHomeDeviceType;
  on?: boolean;
}

export interface SmartHomeBackend {
  initialize(): Promise<void>;
  getState(): Promise<SmartHomeState>;
  listDevices(filter?: SmartHomeListFilter): Promise<SmartHomeDevice[]>;
  getDevice(id: string): Promise<SmartHomeDevice | undefined>;
  applyPatch(deviceId: string, patch: unknown): Promise<SmartHomeApplyResult>;
}

export interface SimulatedBackendOptions {
  dataDir: string;
  /** 设备变更成功落盘后回调（调用方据此向宿主推送事件） */
  onChange?: (device: SmartHomeDevice) => void;
}

type WorldPosition = [number, number, number];

/** 读取设备世界坐标 [x, y, z]（米）。 */
export function getDeviceWorldPosition(device: SmartHomeDevice): WorldPosition {
  return device.worldPosition;
}

const DEVICE_TYPES: readonly SmartHomeDeviceType[] = ["light", "plug", "ac", "curtain"];
const AC_MODES: readonly SmartHomeAcMode[] = ["cool", "heat", "fan", "auto"];
const MOUNTS = ["ceiling", "wall", "floor"] as const;

const PATCH_FIELDS_BY_TYPE: Record<SmartHomeDeviceType, readonly string[]> = {
  light: ["on", "brightness", "colorTempK"],
  plug: ["on"],
  ac: ["on", "targetTemp", "mode"],
  curtain: ["on", "position"],
};

/** 默认户型：12m × 9m，8 个互不重叠的房间（坐标 x 向右、z 向下）。 */
export const DEFAULT_SMART_HOME_LAYOUT: SmartHomeLayout = {
  width: 12,
  depth: 9,
  wallHeight: 2.8,
  rooms: [
    {
      id: "living",
      name: "客厅",
      x: 0,
      z: 0,
      width: 6,
      depth: 4.5,
      color: "#FFE5D9",
      furniture: [
        { kind: "rug", x: 3, z: 2.4, width: 3.2, depth: 2.0, height: 0.02 },
        { kind: "sofa", x: 3, z: 1.0, width: 2.6, depth: 0.9, height: 0.85 },
        { kind: "table", x: 3, z: 2.5, width: 1.2, depth: 0.6, height: 0.45 },
        { kind: "tv", x: 3, z: 4.05, width: 1.8, depth: 0.35, height: 1.1 },
      ],
    },
    {
      id: "dining",
      name: "餐厅",
      x: 6,
      z: 0,
      width: 3,
      depth: 4.5,
      color: "#FFF3C4",
      furniture: [
        { kind: "rug", x: 7.5, z: 2.2, width: 2.4, depth: 2.0, height: 0.02 },
        { kind: "table", x: 7.5, z: 2.2, width: 1.6, depth: 0.9, height: 0.75 },
      ],
    },
    {
      id: "master",
      name: "主卧",
      x: 0,
      z: 4.5,
      width: 3.5,
      depth: 4.5,
      color: "#E8DDFF",
      furniture: [
        { kind: "bed", x: 1.75, z: 6.0, width: 1.8, depth: 2.0, height: 0.55 },
        { kind: "wardrobe", x: 3.05, z: 7.8, width: 0.7, depth: 1.6, height: 2.0 },
        { kind: "rug", x: 1.2, z: 7.9, width: 1.6, depth: 0.9, height: 0.02 },
      ],
    },
    {
      id: "second",
      name: "次卧",
      x: 3.5,
      z: 4.5,
      width: 3,
      depth: 4.5,
      color: "#D9ECFF",
      furniture: [
        { kind: "bed", x: 4.3, z: 6.0, width: 1.4, depth: 2.0, height: 0.55 },
        { kind: "wardrobe", x: 6.05, z: 6.2, width: 0.6, depth: 1.4, height: 2.0 },
        { kind: "desk", x: 5.8, z: 8.3, width: 1.0, depth: 0.5, height: 0.75 },
        { kind: "rug", x: 4.5, z: 7.9, width: 1.4, depth: 0.8, height: 0.02 },
      ],
    },
    {
      id: "study",
      name: "书房",
      x: 6.5,
      z: 4.5,
      width: 2.5,
      depth: 4.5,
      color: "#DDF5E3",
      furniture: [
        { kind: "desk", x: 7.75, z: 5.2, width: 1.4, depth: 0.6, height: 0.75 },
        { kind: "wardrobe", x: 6.95, z: 7.2, width: 0.5, depth: 1.6, height: 2.0 },
        { kind: "rug", x: 8.2, z: 7.2, width: 1.2, depth: 1.6, height: 0.02 },
      ],
    },
    {
      id: "kitchen",
      name: "厨房",
      x: 9,
      z: 0,
      width: 3,
      depth: 4.5,
      color: "#FFE0E8",
      furniture: [
        { kind: "counter", x: 10.5, z: 0.7, width: 2.4, depth: 0.6, height: 0.9 },
        { kind: "sink", x: 9.8, z: 0.7, width: 0.6, depth: 0.4, height: 0.95 },
        { kind: "fridge", x: 11.45, z: 2.2, width: 0.7, depth: 0.8, height: 1.8 },
        { kind: "table", x: 10.0, z: 3.3, width: 1.0, depth: 0.6, height: 0.75 },
      ],
    },
    {
      id: "bath",
      name: "卫生间",
      x: 9,
      z: 4.5,
      width: 1.5,
      depth: 4.5,
      color: "#D9F4F2",
      furniture: [
        { kind: "toilet", x: 9.45, z: 5.3, width: 0.45, depth: 0.65, height: 0.75 },
        { kind: "sink", x: 10.15, z: 5.2, width: 0.5, depth: 0.4, height: 0.85 },
        { kind: "rug", x: 9.75, z: 7.2, width: 0.8, depth: 1.0, height: 0.02 },
      ],
    },
    {
      id: "balcony",
      name: "阳台",
      x: 10.5,
      z: 4.5,
      width: 1.5,
      depth: 4.5,
      color: "#EDF2D8",
      furniture: [
        { kind: "table", x: 11.2, z: 6.2, width: 0.7, depth: 0.7, height: 0.6 },
        { kind: "wardrobe", x: 11.6, z: 8.2, width: 0.6, depth: 0.9, height: 1.8 },
      ],
    },
  ],
};

/** 22 个模拟设备，覆盖全部 8 个房间与 light/plug/ac/curtain 四种类型。 */
export const DEFAULT_SMART_HOME_DEVICES: SmartHomeDevice[] = [
  // 客厅
  {
    id: "living.ceiling",
    name: "客厅主灯",
    roomId: "living",
    type: "light",
    worldPosition: [3, 2.55, 2.25],
    mount: "ceiling",
    on: true,
    brightness: 60,
    colorTempK: 4000,
  },
  {
    id: "living.ambient",
    name: "客厅氛围灯",
    roomId: "living",
    type: "light",
    worldPosition: [0.15, 1.6, 2.25],
    mount: "wall",
    on: true,
    brightness: 45,
    colorTempK: 3000,
  },
  {
    id: "living.floorlamp",
    name: "客厅落地灯",
    roomId: "living",
    type: "light",
    worldPosition: [0.6, 0.35, 1.2],
    mount: "floor",
    on: false,
    brightness: 50,
    colorTempK: 2700,
  },
  {
    id: "living.ac",
    name: "客厅空调",
    roomId: "living",
    type: "ac",
    worldPosition: [3, 1.8, 0.15],
    mount: "wall",
    on: true,
    targetTemp: 24,
    mode: "cool",
  },
  {
    id: "living.curtain",
    name: "客厅窗帘",
    roomId: "living",
    type: "curtain",
    worldPosition: [5.85, 1.7, 2.25],
    mount: "wall",
    on: true,
    position: 70,
  },
  {
    id: "living.tv_plug",
    name: "客厅电视插座",
    roomId: "living",
    type: "plug",
    worldPosition: [3, 1.5, 4.35],
    mount: "wall",
    on: true,
  },
  // 餐厅
  {
    id: "dining.ceiling",
    name: "餐厅吊灯",
    roomId: "dining",
    type: "light",
    worldPosition: [7.5, 2.55, 2.25],
    mount: "ceiling",
    on: true,
    brightness: 70,
    colorTempK: 3500,
  },
  {
    id: "dining.plug",
    name: "餐厅插座",
    roomId: "dining",
    type: "plug",
    worldPosition: [8.85, 1.5, 3.8],
    mount: "wall",
    on: false,
  },
  // 主卧
  {
    id: "master.ceiling",
    name: "主卧吸顶灯",
    roomId: "master",
    type: "light",
    worldPosition: [1.75, 2.55, 6.75],
    mount: "ceiling",
    on: true,
    brightness: 55,
    colorTempK: 3200,
  },
  {
    id: "master.bedside",
    name: "主卧床头灯",
    roomId: "master",
    type: "light",
    worldPosition: [0.15, 1.5, 6.0],
    mount: "wall",
    on: false,
    brightness: 30,
    colorTempK: 2700,
  },
  {
    id: "master.ac",
    name: "主卧空调",
    roomId: "master",
    type: "ac",
    worldPosition: [1.75, 1.8, 8.85],
    mount: "wall",
    on: false,
    targetTemp: 26,
    mode: "cool",
  },
  {
    id: "master.curtain",
    name: "主卧窗帘",
    roomId: "master",
    type: "curtain",
    worldPosition: [3.35, 1.7, 7.0],
    mount: "wall",
    on: false,
    position: 0,
  },
  // 次卧
  {
    id: "second.ceiling",
    name: "次卧吸顶灯",
    roomId: "second",
    type: "light",
    worldPosition: [5, 2.55, 6.75],
    mount: "ceiling",
    on: false,
    brightness: 50,
    colorTempK: 4000,
  },
  {
    id: "second.ac",
    name: "次卧空调",
    roomId: "second",
    type: "ac",
    worldPosition: [5, 1.8, 4.65],
    mount: "wall",
    on: false,
    targetTemp: 25,
    mode: "auto",
  },
  {
    id: "second.desk_plug",
    name: "次卧书桌插座",
    roomId: "second",
    type: "plug",
    worldPosition: [5.8, 1.5, 8.7],
    mount: "wall",
    on: true,
  },
  // 书房
  {
    id: "study.desk_lamp",
    name: "书房台灯",
    roomId: "study",
    type: "light",
    worldPosition: [7.75, 1.6, 4.65],
    mount: "wall",
    on: true,
    brightness: 85,
    colorTempK: 5000,
  },
  {
    id: "study.plug",
    name: "书房插座",
    roomId: "study",
    type: "plug",
    worldPosition: [6.65, 1.5, 5.2],
    mount: "wall",
    on: false,
  },
  {
    id: "study.curtain",
    name: "书房窗帘",
    roomId: "study",
    type: "curtain",
    worldPosition: [8.85, 1.7, 6.9],
    mount: "wall",
    on: true,
    position: 40,
  },
  // 厨房
  {
    id: "kitchen.ceiling",
    name: "厨房主灯",
    roomId: "kitchen",
    type: "light",
    worldPosition: [10.5, 2.55, 2.25],
    mount: "ceiling",
    on: true,
    brightness: 90,
    colorTempK: 5000,
  },
  // 卫生间
  {
    id: "bath.light",
    name: "卫生间灯",
    roomId: "bath",
    type: "light",
    worldPosition: [9.75, 2.55, 6.75],
    mount: "ceiling",
    on: false,
    brightness: 70,
    colorTempK: 4000,
  },
  // 阳台
  {
    id: "balcony.light",
    name: "阳台灯",
    roomId: "balcony",
    type: "light",
    worldPosition: [11.25, 2.55, 6.75],
    mount: "ceiling",
    on: false,
    brightness: 55,
    colorTempK: 3000,
  },
  {
    id: "balcony.curtain",
    name: "阳台窗帘",
    roomId: "balcony",
    type: "curtain",
    worldPosition: [10.65, 1.7, 6.75],
    mount: "wall",
    on: true,
    position: 100,
  },
];

export function createDefaultSmartHomeState(now = Date.now()): SmartHomeState {
  return {
    version: 1,
    layout: structuredClone(DEFAULT_SMART_HOME_LAYOUT),
    devices: structuredClone(DEFAULT_SMART_HOME_DEVICES),
    updatedAt: now,
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositionTuple(value: unknown): value is WorldPosition {
  return Array.isArray(value) && value.length === 3 && value.every((coord: unknown) => isFiniteNumber(coord));
}

function layoutMatchesDefault(layout: unknown): boolean {
  if (!isRecord(layout)) return false;
  if (
    layout.width !== DEFAULT_SMART_HOME_LAYOUT.width ||
    layout.depth !== DEFAULT_SMART_HOME_LAYOUT.depth ||
    layout.wallHeight !== DEFAULT_SMART_HOME_LAYOUT.wallHeight
  ) {
    return false;
  }
  if (!Array.isArray(layout.rooms)) return false;
  if (layout.rooms.length !== DEFAULT_SMART_HOME_LAYOUT.rooms.length) return false;
  const storedRooms = new Map<string, Record<string, unknown>>();
  for (const room of layout.rooms) {
    if (!isRecord(room) || typeof room.id !== "string") return false;
    storedRooms.set(room.id, room);
  }
  for (const expected of DEFAULT_SMART_HOME_LAYOUT.rooms) {
    const actual = storedRooms.get(expected.id);
    if (!actual) return false;
    if (
      actual.x !== expected.x ||
      actual.z !== expected.z ||
      actual.width !== expected.width ||
      actual.depth !== expected.depth
    ) {
      return false;
    }
  }
  return true;
}

function isValidDevice(value: unknown, roomIds: ReadonlySet<string>): value is SmartHomeDevice {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || !value.id) return false;
  if (typeof value.name !== "string" || !value.name) return false;
  if (typeof value.roomId !== "string" || !roomIds.has(value.roomId)) return false;
  if (typeof value.type !== "string" || !DEVICE_TYPES.includes(value.type as SmartHomeDeviceType)) return false;
  if (!isPositionTuple(value.worldPosition)) return false;
  if (typeof value.mount !== "string" || !MOUNTS.includes(value.mount as (typeof MOUNTS)[number])) return false;
  if (typeof value.on !== "boolean") return false;

  switch (value.type as SmartHomeDeviceType) {
    case "light":
      return (
        isFiniteNumber(value.brightness) &&
        value.brightness >= 0 &&
        value.brightness <= 100 &&
        isFiniteNumber(value.colorTempK) &&
        value.colorTempK >= 2700 &&
        value.colorTempK <= 6500
      );
    case "plug":
      return true;
    case "ac":
      return (
        isFiniteNumber(value.targetTemp) &&
        value.targetTemp >= 16 &&
        value.targetTemp <= 30 &&
        typeof value.mode === "string" &&
        AC_MODES.includes(value.mode as SmartHomeAcMode)
      );
    case "curtain":
      return isFiniteNumber(value.position) && value.position >= 0 && value.position <= 100;
    default:
      return false;
  }
}

function isValidStoredState(value: unknown): value is SmartHomeState {
  if (!isRecord(value)) return false;
  if (!isFiniteNumber(value.version) || value.version < 0) return false;
  if (!isFiniteNumber(value.updatedAt)) return false;
  if (!layoutMatchesDefault(value.layout)) return false;
  if (!Array.isArray(value.devices) || value.devices.length === 0) return false;
  const roomIds = new Set(DEFAULT_SMART_HOME_LAYOUT.rooms.map((room) => room.id));
  const seenIds = new Set<string>();
  for (const device of value.devices) {
    if (!isValidDevice(device, roomIds)) return false;
    if (seenIds.has(device.id)) return false;
    seenIds.add(device.id);
  }
  return true;
}

type PatchValidation =
  | { ok: true; patch: SmartHomeDevicePatch }
  | { ok: false; code: "SMART_HOME_INVALID_PATCH"; message: string };

function invalidPatch(message: string): PatchValidation {
  return { ok: false, code: "SMART_HOME_INVALID_PATCH", message };
}

function checkRange(
  value: unknown,
  min: number,
  max: number,
  field: string,
  label: string,
  unit = "",
): string | null {
  if (!isFiniteNumber(value)) {
    return `字段「${field}」（${label}）必须是 ${min}–${max}${unit} 之间的有限数字`;
  }
  if (value < min || value > max) {
    return `字段「${field}」（${label}）超出范围：需在 ${min}–${max}${unit} 之间，收到 ${value}`;
  }
  return null;
}

function validatePatch(device: SmartHomeDevice, patch: unknown): PatchValidation {
  if (!isRecord(patch)) return invalidPatch("控制参数必须是一个对象");
  const keys = Object.keys(patch);
  if (keys.length === 0) {
    return invalidPatch(
      `控制参数为空：设备「${device.name}」（${device.type}）至少需要一个字段（${PATCH_FIELDS_BY_TYPE[device.type].join("、")}）`,
    );
  }
  const allowed = PATCH_FIELDS_BY_TYPE[device.type];
  const normalized: SmartHomeDevicePatch = {};
  for (const key of keys) {
    const value = patch[key];
    if (!allowed.includes(key)) {
      return invalidPatch(
        `设备「${device.name}」（${device.type}）不支持字段「${key}」，允许的字段：${allowed.join("、")}`,
      );
    }
    if (key === "on") {
      if (typeof value !== "boolean") return invalidPatch("字段「on」必须是布尔值（true/false）");
      normalized.on = value;
    } else if (key === "brightness") {
      const error = checkRange(value, 0, 100, "brightness", "亮度");
      if (error) return invalidPatch(error);
      normalized.brightness = value as number;
    } else if (key === "colorTempK") {
      const error = checkRange(value, 2700, 6500, "colorTempK", "色温", "K");
      if (error) return invalidPatch(error);
      normalized.colorTempK = value as number;
    } else if (key === "targetTemp") {
      const error = checkRange(value, 16, 30, "targetTemp", "目标温度", "℃");
      if (error) return invalidPatch(error);
      normalized.targetTemp = value as number;
    } else if (key === "position") {
      const error = checkRange(value, 0, 100, "position", "开合度");
      if (error) return invalidPatch(error);
      normalized.position = value as number;
    } else if (key === "mode") {
      if (typeof value !== "string" || !AC_MODES.includes(value as SmartHomeAcMode)) {
        return invalidPatch("字段「mode」必须是 cool、heat、fan、auto 之一");
      }
      normalized.mode = value as SmartHomeAcMode;
    }
  }
  return { ok: true, patch: normalized };
}

/** 基于内存状态与 JSON 落盘的模拟智能家居后端。 */
export class SimulatedBackend implements SmartHomeBackend {
  private readonly store: PluginJsonStore<SmartHomeState>;
  private readonly onChange?: (device: SmartHomeDevice) => void;
  private ready: Promise<void> | null = null;

  constructor(options: SimulatedBackendOptions) {
    this.onChange = options.onChange;
    this.store = new PluginJsonStore<SmartHomeState>(
      path.join(options.dataDir, "state.json"),
      () => createDefaultSmartHomeState(),
    );
  }

  initialize(): Promise<void> {
    if (!this.ready) {
      this.ready = this.loadAndNormalize().catch((error: unknown) => {
        this.ready = null;
        throw error;
      });
    }
    return this.ready;
  }

  private async loadAndNormalize(): Promise<void> {
    const loaded = await this.store.load();
    const state = isValidStoredState(loaded) ? loaded : createDefaultSmartHomeState();
    // 初始化时总是落盘一次，保证缺失/损坏/旧版状态被修复为合法默认态。
    await this.store.save(state);
  }

  private async ensureReady(): Promise<void> {
    if (!this.ready) {
      await this.initialize();
    } else {
      await this.ready;
    }
  }

  async getState(): Promise<SmartHomeState> {
    await this.ensureReady();
    return this.store.load();
  }

  async listDevices(filter: SmartHomeListFilter = {}): Promise<SmartHomeDevice[]> {
    const state = await this.getState();
    let devices = state.devices;
    if (filter.room !== undefined) {
      const query = filter.room.trim().toLowerCase();
      if (query) {
        const matchedRoomIds = new Set(
          state.layout.rooms
            .filter((room) => room.id.toLowerCase() === query || room.name.toLowerCase() === query)
            .map((room) => room.id),
        );
        devices = devices.filter((device) => matchedRoomIds.has(device.roomId));
      }
    }
    if (filter.type !== undefined) {
      devices = devices.filter((device) => device.type === filter.type);
    }
    if (filter.on !== undefined) {
      devices = devices.filter((device) => device.on === filter.on);
    }
    return devices;
  }

  async getDevice(id: string): Promise<SmartHomeDevice | undefined> {
    const state = await this.getState();
    return state.devices.find((device) => device.id === id);
  }

  async applyPatch(deviceId: string, patch: unknown): Promise<SmartHomeApplyResult> {
    await this.ensureReady();
    const current = await this.store.load();
    const existing = current.devices.find((device) => device.id === deviceId);
    if (!existing) {
      return {
        ok: false,
        code: "SMART_HOME_DEVICE_NOT_FOUND",
        message: `未找到设备「${deviceId}」，请先调用 smart_home_list_devices 查看可用设备`,
      };
    }
    const validation = validatePatch(existing, patch);
    if (!validation.ok) return validation;
    const normalized = validation.patch;

    const updatedState = await this.store.update((draft) => {
      const target = draft.devices.find((device) => device.id === deviceId);
      if (!target) return;
      Object.assign(target, normalized);
      draft.version += 1;
      draft.updatedAt = Date.now();
    });
    const updated = updatedState.devices.find((device) => device.id === deviceId) ?? existing;
    this.onChange?.(updated);
    return { ok: true, device: updated };
  }
}
