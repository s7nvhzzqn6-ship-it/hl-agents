import { copyFile, readFile } from "node:fs/promises";
import path from "node:path";
import type {
  SmartHomeAcMode,
  SmartHomeAddDeviceInput,
  SmartHomeAddRoomInput,
  SmartHomeDevice,
  SmartHomeDeviceEditPatch,
  SmartHomeDevicePatch,
  SmartHomeDeviceType,
  SmartHomeHistorySummary,
  SmartHomeLayout,
  SmartHomeRoom,
  SmartHomeRoomPatch,
  SmartHomeState,
  SmartHomeStateChangedEvent,
} from "@hl/contracts";
import { PluginJsonStore, isRecord, writeJsonFileAtomic } from "@hl/plugin-sdk";
import { failure, type SmartHomeErrorCode, type SmartHomeFailure } from "./errors.ts";
import {
  MAX_HISTORY,
  applyStructuralOp,
  createEmptyHistory,
  createHistoryEntry,
  loadHistoryFile,
  summarizeHistory,
  type SmartHomeHistoryFile,
} from "./history.ts";
import { checkLayoutInvariants, round2 } from "./layout.ts";
import {
  planAddDevice,
  planAddRoom,
  planRemoveDevice,
  planRemoveRoom,
  planUpdateDevice,
  planUpdateRoom,
  type PlanOutcome,
  type StructuralPlan,
} from "./planner.ts";
import {
  addDeviceInputSchema,
  addRoomInputSchema,
  removeDeviceInputSchema,
  removeRoomInputSchema,
  smartHomeStateSchema,
  updateDevicePatchSchema,
  updateRoomPatchSchema,
  undoRedoInputSchema,
  zodErrorMessage,
} from "./schemas.ts";

export type SmartHomeApplyResult =
  | { ok: true; device: SmartHomeDevice }
  | SmartHomeFailure;

export interface SmartHomeListFilter {
  room?: string;
  type?: SmartHomeDeviceType;
  on?: boolean;
}

export type SmartHomeAddDeviceOutcome =
  | { ok: true; state: SmartHomeState; device: SmartHomeDevice }
  | SmartHomeFailure;
export type SmartHomeUpdateDeviceOutcome =
  | { ok: true; state: SmartHomeState; device: SmartHomeDevice }
  | SmartHomeFailure;
export type SmartHomeRemoveDeviceOutcome =
  | { ok: true; state: SmartHomeState; deviceId: string }
  | SmartHomeFailure;
export type SmartHomeAddRoomOutcome =
  | { ok: true; state: SmartHomeState; room: SmartHomeRoom }
  | SmartHomeFailure;
export type SmartHomeUpdateRoomOutcome =
  | { ok: true; state: SmartHomeState; room: SmartHomeRoom }
  | SmartHomeFailure;
export type SmartHomeRemoveRoomOutcome =
  | { ok: true; state: SmartHomeState; roomId: string }
  | SmartHomeFailure;
export type SmartHomeUndoOutcome =
  | { ok: true; state: SmartHomeState; undoneLabel: string }
  | SmartHomeFailure;
export type SmartHomeRedoOutcome =
  | { ok: true; state: SmartHomeState; redoneLabel: string }
  | SmartHomeFailure;
export type SmartHomeResetOutcome =
  | { ok: true; state: SmartHomeState }
  | SmartHomeFailure;

export interface SmartHomeBackend {
  initialize(): Promise<void>;
  getState(): Promise<SmartHomeState>;
  getHistory(): Promise<SmartHomeHistorySummary>;
  listDevices(filter?: SmartHomeListFilter): Promise<SmartHomeDevice[]>;
  getDevice(id: string): Promise<SmartHomeDevice | undefined>;
  applyPatch(deviceId: string, patch: unknown): Promise<SmartHomeApplyResult>;
  addDevice(input: SmartHomeAddDeviceInput, expectedRevision?: number): Promise<SmartHomeAddDeviceOutcome>;
  updateDevice(
    deviceId: string,
    patch: SmartHomeDeviceEditPatch,
    expectedRevision?: number,
  ): Promise<SmartHomeUpdateDeviceOutcome>;
  removeDevice(deviceId: string, expectedRevision?: number): Promise<SmartHomeRemoveDeviceOutcome>;
  addRoom(input: SmartHomeAddRoomInput, expectedRevision?: number): Promise<SmartHomeAddRoomOutcome>;
  updateRoom(
    roomId: string,
    patch: SmartHomeRoomPatch,
    expectedRevision?: number,
  ): Promise<SmartHomeUpdateRoomOutcome>;
  removeRoom(roomId: string, expectedRevision?: number): Promise<SmartHomeRemoveRoomOutcome>;
  undo(expectedRevision?: number): Promise<SmartHomeUndoOutcome>;
  redo(expectedRevision?: number): Promise<SmartHomeRedoOutcome>;
  resetDefault(expectedRevision?: number): Promise<SmartHomeResetOutcome>;
}

export interface SimulatedBackendOptions {
  dataDir: string;
  /** 设备控制变更成功落盘后回调（调用方据此向宿主推送事件） */
  onChange?: (device: SmartHomeDevice) => void;
  /** 结构变更成功落盘后回调（轻量事件，不含完整 state） */
  onStateChange?: (state: SmartHomeState, event: SmartHomeStateChangedEvent) => void;
  /** 历史栈变化后回调 */
  onHistoryChange?: (summary: SmartHomeHistorySummary) => void;
  /** 诊断日志（默认写 stderr） */
  log?: (message: string) => void;
}

type WorldPosition = [number, number, number];

/** 读取设备世界坐标 [x, y, z]（米）。 */
export function getDeviceWorldPosition(device: SmartHomeDevice): WorldPosition {
  return device.worldPosition;
}

const DEVICE_TYPES: readonly SmartHomeDeviceType[] = ["light", "plug", "ac", "curtain"];
const AC_MODES: readonly SmartHomeAcMode[] = ["cool", "heat", "fan", "auto"];
const MOUNTS = ["ceiling", "wall", "floor"] as const;
const STATE_SCHEMA_VERSION = 2;

const PATCH_FIELDS_BY_TYPE: Record<SmartHomeDeviceType, readonly string[]> = {
  light: ["on", "brightness", "colorTempK"],
  plug: ["on"],
  ac: ["on", "targetTemp", "mode"],
  curtain: ["on", "position"],
};

/**
 * 默认户型：12m × 9m，8 个互不重叠的房间（坐标 x 向右、z 向下）。
 * 家具 x/z 为房间内局部坐标（前端按 room.x + f.x / room.z + f.z 渲染）。
 */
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
        { kind: "rug", x: 1.5, z: 2.2, width: 2.4, depth: 2.0, height: 0.02 },
        { kind: "table", x: 1.5, z: 2.2, width: 1.6, depth: 0.9, height: 0.75 },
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
        { kind: "bed", x: 1.75, z: 1.5, width: 1.8, depth: 2.0, height: 0.55 },
        { kind: "wardrobe", x: 3.05, z: 3.3, width: 0.7, depth: 1.6, height: 2.0 },
        { kind: "rug", x: 1.2, z: 3.4, width: 1.6, depth: 0.9, height: 0.02 },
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
        { kind: "bed", x: 0.8, z: 1.5, width: 1.4, depth: 2.0, height: 0.55 },
        { kind: "wardrobe", x: 2.55, z: 1.7, width: 0.6, depth: 1.4, height: 2.0 },
        { kind: "desk", x: 2.3, z: 3.8, width: 1.0, depth: 0.5, height: 0.75 },
        { kind: "rug", x: 1.0, z: 3.4, width: 1.4, depth: 0.8, height: 0.02 },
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
        { kind: "desk", x: 1.25, z: 0.7, width: 1.4, depth: 0.6, height: 0.75 },
        { kind: "wardrobe", x: 0.45, z: 2.7, width: 0.5, depth: 1.6, height: 2.0 },
        { kind: "rug", x: 1.7, z: 2.7, width: 1.2, depth: 1.6, height: 0.02 },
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
        { kind: "counter", x: 1.5, z: 0.7, width: 2.4, depth: 0.6, height: 0.9 },
        { kind: "sink", x: 0.8, z: 0.7, width: 0.6, depth: 0.4, height: 0.95 },
        { kind: "fridge", x: 2.45, z: 2.2, width: 0.7, depth: 0.8, height: 1.8 },
        { kind: "table", x: 1.0, z: 3.3, width: 1.0, depth: 0.6, height: 0.75 },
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
        { kind: "toilet", x: 0.45, z: 0.8, width: 0.45, depth: 0.65, height: 0.75 },
        { kind: "sink", x: 1.15, z: 0.7, width: 0.5, depth: 0.4, height: 0.85 },
        { kind: "rug", x: 0.75, z: 2.7, width: 0.8, depth: 1.0, height: 0.02 },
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
        { kind: "table", x: 0.7, z: 1.7, width: 0.7, depth: 0.7, height: 0.6 },
        { kind: "wardrobe", x: 1.1, z: 3.7, width: 0.6, depth: 0.9, height: 1.8 },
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
    schemaVersion: STATE_SCHEMA_VERSION,
    version: 1,
    structuralRevision: 0,
    layout: structuredClone(DEFAULT_SMART_HOME_LAYOUT),
    devices: structuredClone(DEFAULT_SMART_HOME_DEVICES),
    updatedAt: now,
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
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

function formatTimestamp(date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/** v1 → v2：家具从世界坐标改为房间内局部坐标；结构化字段补齐。 */
function migrateStoredState(raw: unknown): { value: unknown } {
  if (!isRecord(raw)) return { value: raw };
  const schemaVersion = typeof raw.schemaVersion === "number" ? raw.schemaVersion : 1;
  if (schemaVersion >= STATE_SCHEMA_VERSION) return { value: raw };
  const clone = structuredClone(raw) as Record<string, unknown>;
  clone.schemaVersion = STATE_SCHEMA_VERSION;
  clone.structuralRevision = 0;
  const layout = clone.layout;
  if (isRecord(layout) && Array.isArray(layout.rooms)) {
    for (const room of layout.rooms) {
      if (!isRecord(room) || !Array.isArray(room.furniture)) continue;
      const roomX = typeof room.x === "number" ? room.x : 0;
      const roomZ = typeof room.z === "number" ? room.z : 0;
      for (const item of room.furniture) {
        if (!isRecord(item)) continue;
        if (typeof item.x === "number") item.x = round2(item.x - roomX);
        if (typeof item.z === "number") item.z = round2(item.z - roomZ);
      }
    }
  }
  return { value: clone };
}

type StateValidation =
  | { ok: true; state: SmartHomeState }
  | { ok: false; reason: string };

function validateStoredState(raw: unknown): StateValidation {
  const parsed = smartHomeStateSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: zodErrorMessage(parsed.error) };
  const state = parsed.data as SmartHomeState;
  const violations = checkLayoutInvariants(state.layout, state.devices);
  if (violations.length > 0) return { ok: false, reason: violations[0] ?? "布局约束校验失败" };
  return {
    ok: true,
    state: {
      ...state,
      schemaVersion: STATE_SCHEMA_VERSION,
      structuralRevision: state.structuralRevision ?? 0,
    },
  };
}

function normalizeExpectedRevision(
  value: unknown,
): { ok: true; revision: number } | SmartHomeFailure {
  if (value === undefined || value === null) {
    return failure("SMART_HOME_INVALID_ARGS", "缺少 expectedRevision");
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return failure("SMART_HOME_INVALID_ARGS", "expectedRevision 必须是非负整数");
  }
  return { ok: true, revision: value };
}

function conflictFailure(currentRevision: number): SmartHomeFailure {
  return failure("SMART_HOME_VERSION_CONFLICT", `布局已被其它操作修改，请刷新后重试（当前版本 ${currentRevision}）`);
}

/** 基于 JSON 落盘的模拟智能家居后端（控制 + 结构编辑 + 撤销/重做）。 */
export class SimulatedBackend implements SmartHomeBackend {
  private readonly dataDir: string;
  private readonly stateFile: string;
  private readonly historyFile: string;
  private readonly store: PluginJsonStore<SmartHomeState>;
  private readonly onChange?: (device: SmartHomeDevice) => void;
  private readonly onStateChange?: (state: SmartHomeState, event: SmartHomeStateChangedEvent) => void;
  private readonly onHistoryChange?: (summary: SmartHomeHistorySummary) => void;
  private readonly log: (message: string) => void;
  private history: SmartHomeHistoryFile = createEmptyHistory(0);
  private ready: Promise<void> | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(options: SimulatedBackendOptions) {
    this.dataDir = options.dataDir;
    this.stateFile = path.join(options.dataDir, "state.json");
    this.historyFile = path.join(options.dataDir, "history.json");
    this.onChange = options.onChange;
    this.onStateChange = options.onStateChange;
    this.onHistoryChange = options.onHistoryChange;
    this.log = options.log ?? ((message: string) => console.error(message));
    this.store = new PluginJsonStore<SmartHomeState>(
      this.stateFile,
      () => createDefaultSmartHomeState(),
    );
  }

  initialize(): Promise<void> {
    if (!this.ready) {
      this.ready = this.enqueue(() => this.loadAndNormalize()).catch((error: unknown) => {
        this.ready = null;
        throw error;
      });
    }
    return this.ready;
  }

  private async backupCorrupt(reason: string): Promise<void> {
    const backupFile = path.join(this.dataDir, `state.corrupt-${formatTimestamp()}.json`);
    try {
      await copyFile(this.stateFile, backupFile);
      this.log(
        `[smart-home] 状态文件无效（${reason}），已备份到 ${backupFile} 并重置为默认状态`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`[smart-home] 状态文件无效（${reason}），备份失败（${message}），已重置为默认状态`);
    }
  }

  private async loadAndNormalize(): Promise<void> {
    let rawText: string | null = null;
    try {
      rawText = await readFile(this.stateFile, "utf8");
    } catch (error) {
      const code = isRecord(error) ? error.code : undefined;
      if (code !== "ENOENT") {
        const message = error instanceof Error ? error.message : String(error);
        this.log(`[smart-home] 读取状态文件失败（${message}），将使用默认状态`);
      }
    }

    let nextState: SmartHomeState;
    if (rawText === null) {
      nextState = createDefaultSmartHomeState();
    } else {
      let parsed: unknown;
      let parseError: string | null = null;
      try {
        parsed = JSON.parse(rawText) as unknown;
      } catch (error) {
        parseError = error instanceof Error ? error.message : String(error);
      }
      if (parseError !== null) {
        await this.backupCorrupt(`JSON 解析失败：${parseError}`);
        nextState = createDefaultSmartHomeState();
      } else {
        const migrated = migrateStoredState(parsed);
        const validation = validateStoredState(migrated.value);
        if (!validation.ok) {
          await this.backupCorrupt(`状态校验失败：${validation.reason}`);
          nextState = createDefaultSmartHomeState();
        } else {
          nextState = validation.state;
        }
      }
    }

    await this.store.save(nextState);
    const state = await this.store.load();
    const structuralRevision = state.structuralRevision ?? 0;
    this.history = await loadHistoryFile(this.historyFile, structuralRevision);
    await writeJsonFileAtomic(this.historyFile, this.history);
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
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
    const state = await this.store.load();
    return structuredClone(state);
  }

  async getHistory(): Promise<SmartHomeHistorySummary> {
    await this.ensureReady();
    const state = await this.store.load();
    return summarizeHistory(this.history, state.structuralRevision ?? 0);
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
    return this.enqueue(async () => {
      const current = await this.store.load();
      const existing = current.devices.find((device) => device.id === deviceId);
      if (!existing) {
        return failure(
          "SMART_HOME_DEVICE_NOT_FOUND",
          `未找到设备「${deviceId}」，请先调用 smart_home_list_devices 查看可用设备`,
        );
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
      const resultDevice = structuredClone(updated);
      this.onChange?.(resultDevice);
      return { ok: true, device: resultDevice };
    });
  }

  private async commitStructural<T>(
    expectedRevisionRaw: unknown,
    planFactory: (state: SmartHomeState) => PlanOutcome<T>,
  ): Promise<{ ok: true; state: SmartHomeState; value: T } | SmartHomeFailure> {
    const revisionCheck = normalizeExpectedRevision(expectedRevisionRaw);
    if (!revisionCheck.ok) return revisionCheck;
    const expectedRevision = revisionCheck.revision;
    await this.ensureReady();
    return this.enqueue(async () => {
      const current = await this.store.load();
      const currentRevision = current.structuralRevision ?? 0;
      if (expectedRevision !== currentRevision) return conflictFailure(currentRevision);
      const outcome = planFactory(current);
      if (!outcome.ok) return outcome;
      const plan: StructuralPlan<T> = outcome.plan;
      const applied = applyStructuralOp(current, plan.op);
      if (!applied.ok) return failure("SMART_HOME_INVALID_PATCH", applied.message);

      const nextRevision = currentRevision + 1;
      const nextState: SmartHomeState = {
        ...applied.state,
        schemaVersion: STATE_SCHEMA_VERSION,
        structuralRevision: nextRevision,
        version: current.version + 1,
        updatedAt: Date.now(),
      };
      const entry = createHistoryEntry(plan.op, plan.label);
      const nextHistory: SmartHomeHistoryFile = {
        schemaVersion: 1,
        revision: nextRevision,
        undo: [...this.history.undo, entry].slice(-MAX_HISTORY),
        redo: [],
      };
      await this.store.save(nextState);
      await writeJsonFileAtomic(this.historyFile, nextHistory);
      this.history = nextHistory;

      const event: SmartHomeStateChangedEvent = {
        structuralRevision: nextRevision,
        reason: plan.reason,
        entity: plan.entity,
      };
      const summary = summarizeHistory(nextHistory, nextRevision);
      this.onStateChange?.(structuredClone(nextState), event);
      this.onHistoryChange?.(summary);
      return { ok: true, state: structuredClone(nextState), value: structuredClone(plan.value) };
    });
  }

  async addDevice(
    input: SmartHomeAddDeviceInput,
    expectedRevision?: number,
  ): Promise<SmartHomeAddDeviceOutcome> {
    const parsed = addDeviceInputSchema.safeParse(input);
    if (!parsed.success) return failure("SMART_HOME_INVALID_ARGS", zodErrorMessage(parsed.error));
    const revisionRaw = expectedRevision !== undefined ? expectedRevision : parsed.data.expectedRevision;
    const result = await this.commitStructural(revisionRaw, (state) =>
      planAddDevice(state, {
        roomId: parsed.data.roomId,
        type: parsed.data.type,
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.worldPosition !== undefined
          ? { worldPosition: parsed.data.worldPosition }
          : {}),
      }),
    );
    if (!result.ok) return result;
    return { ok: true, state: result.state, device: result.value };
  }

  async updateDevice(
    deviceId: string,
    patch: SmartHomeDeviceEditPatch,
    expectedRevision?: number,
  ): Promise<SmartHomeUpdateDeviceOutcome> {
    if (typeof deviceId !== "string" || !deviceId.trim()) {
      return failure("SMART_HOME_INVALID_ARGS", "缺少设备 id");
    }
    const parsed = updateDevicePatchSchema.safeParse(patch);
    if (!parsed.success) return failure("SMART_HOME_INVALID_ARGS", zodErrorMessage(parsed.error));
    const result = await this.commitStructural(expectedRevision, (state) =>
      planUpdateDevice(state, deviceId.trim(), parsed.data),
    );
    if (!result.ok) return result;
    return { ok: true, state: result.state, device: result.value };
  }

  async removeDevice(
    deviceId: string,
    expectedRevision?: number,
  ): Promise<SmartHomeRemoveDeviceOutcome> {
    const parsed = removeDeviceInputSchema.safeParse({ deviceId, expectedRevision });
    if (!parsed.success) return failure("SMART_HOME_INVALID_ARGS", zodErrorMessage(parsed.error));
    const result = await this.commitStructural(expectedRevision, (state) =>
      planRemoveDevice(state, parsed.data.deviceId),
    );
    if (!result.ok) return result;
    return { ok: true, state: result.state, deviceId: result.value };
  }

  async addRoom(
    input: SmartHomeAddRoomInput,
    expectedRevision?: number,
  ): Promise<SmartHomeAddRoomOutcome> {
    const parsed = addRoomInputSchema.safeParse(input);
    if (!parsed.success) return failure("SMART_HOME_INVALID_ARGS", zodErrorMessage(parsed.error));
    const revisionRaw = expectedRevision !== undefined ? expectedRevision : parsed.data.expectedRevision;
    const result = await this.commitStructural(revisionRaw, (state) =>
      planAddRoom(state, {
        name: parsed.data.name,
        x: parsed.data.x,
        z: parsed.data.z,
        width: parsed.data.width,
        depth: parsed.data.depth,
        ...(parsed.data.color !== undefined ? { color: parsed.data.color } : {}),
      }),
    );
    if (!result.ok) return result;
    return { ok: true, state: result.state, room: result.value };
  }

  async updateRoom(
    roomId: string,
    patch: SmartHomeRoomPatch,
    expectedRevision?: number,
  ): Promise<SmartHomeUpdateRoomOutcome> {
    if (typeof roomId !== "string" || !roomId.trim()) {
      return failure("SMART_HOME_INVALID_ARGS", "缺少房间 id");
    }
    const parsed = updateRoomPatchSchema.safeParse(patch);
    if (!parsed.success) return failure("SMART_HOME_INVALID_ARGS", zodErrorMessage(parsed.error));
    const result = await this.commitStructural(expectedRevision, (state) =>
      planUpdateRoom(state, roomId.trim(), parsed.data),
    );
    if (!result.ok) return result;
    return { ok: true, state: result.state, room: result.value };
  }

  async removeRoom(
    roomId: string,
    expectedRevision?: number,
  ): Promise<SmartHomeRemoveRoomOutcome> {
    const parsed = removeRoomInputSchema.safeParse({ roomId, expectedRevision });
    if (!parsed.success) return failure("SMART_HOME_INVALID_ARGS", zodErrorMessage(parsed.error));
    const result = await this.commitStructural(expectedRevision, (state) =>
      planRemoveRoom(state, parsed.data.roomId),
    );
    if (!result.ok) return result;
    return { ok: true, state: result.state, roomId: result.value };
  }

  private async performHistoryAction(
    direction: "undo" | "redo",
    expectedRevisionRaw: unknown,
  ): Promise<{ ok: true; state: SmartHomeState; label: string } | SmartHomeFailure> {
    const revisionCheck = normalizeExpectedRevision(expectedRevisionRaw);
    if (!revisionCheck.ok) return revisionCheck;
    const expectedRevision = revisionCheck.revision;
    await this.ensureReady();
    return this.enqueue(async () => {
      const current = await this.store.load();
      const currentRevision = current.structuralRevision ?? 0;
      if (expectedRevision !== currentRevision) return conflictFailure(currentRevision);
      const source = direction === "undo" ? this.history.undo : this.history.redo;
      if (source.length === 0) {
        return direction === "undo"
          ? failure("SMART_HOME_NOTHING_TO_UNDO", "没有可撤销的操作")
          : failure("SMART_HOME_NOTHING_TO_REDO", "没有可重做的操作");
      }
      const entry = source[source.length - 1]!;
      const op = direction === "undo" ? entry.undo : entry.do;
      const applied = applyStructuralOp(current, op);
      if (!applied.ok) {
        return failure(
          "SMART_HOME_INVALID_PATCH",
          `无法${direction === "undo" ? "撤销" : "重做"}操作「${entry.label}」：${applied.message}`,
        );
      }
      const nextRevision = currentRevision + 1;
      const nextState: SmartHomeState = {
        ...applied.state,
        schemaVersion: STATE_SCHEMA_VERSION,
        structuralRevision: nextRevision,
        version: current.version + 1,
        updatedAt: Date.now(),
      };
      const nextHistory: SmartHomeHistoryFile =
        direction === "undo"
          ? {
              schemaVersion: 1,
              revision: nextRevision,
              undo: this.history.undo.slice(0, -1),
              redo: [...this.history.redo, entry],
            }
          : {
              schemaVersion: 1,
              revision: nextRevision,
              undo: [...this.history.undo, entry].slice(-MAX_HISTORY),
              redo: this.history.redo.slice(0, -1),
            };
      await this.store.save(nextState);
      await writeJsonFileAtomic(this.historyFile, nextHistory);
      this.history = nextHistory;

      const event: SmartHomeStateChangedEvent = {
        structuralRevision: nextRevision,
        reason: direction,
      };
      const summary = summarizeHistory(nextHistory, nextRevision);
      this.onStateChange?.(structuredClone(nextState), event);
      this.onHistoryChange?.(summary);
      return { ok: true, state: structuredClone(nextState), label: entry.label };
    });
  }

  async undo(expectedRevision?: number): Promise<SmartHomeUndoOutcome> {
    const result = await this.performHistoryAction("undo", expectedRevision);
    if (!result.ok) return result;
    return { ok: true, state: result.state, undoneLabel: result.label };
  }

  async redo(expectedRevision?: number): Promise<SmartHomeRedoOutcome> {
    const result = await this.performHistoryAction("redo", expectedRevision);
    if (!result.ok) return result;
    return { ok: true, state: result.state, redoneLabel: result.label };
  }

  async resetDefault(expectedRevision?: number): Promise<SmartHomeResetOutcome> {
    const revisionCheck = normalizeExpectedRevision(expectedRevision);
    if (!revisionCheck.ok) return revisionCheck;
    const expected = revisionCheck.revision;
    await this.ensureReady();
    return this.enqueue(async () => {
      const current = await this.store.load();
      const currentRevision = current.structuralRevision ?? 0;
      if (expected !== currentRevision) return conflictFailure(currentRevision);
      const nextRevision = currentRevision + 1;
      const defaults = createDefaultSmartHomeState();
      const nextState: SmartHomeState = {
        ...defaults,
        schemaVersion: STATE_SCHEMA_VERSION,
        structuralRevision: nextRevision,
        version: current.version + 1,
        updatedAt: Date.now(),
      };
      const nextHistory = createEmptyHistory(nextRevision);
      await this.store.save(nextState);
      await writeJsonFileAtomic(this.historyFile, nextHistory);
      this.history = nextHistory;

      const event: SmartHomeStateChangedEvent = {
        structuralRevision: nextRevision,
        reason: "reset",
      };
      const summary = summarizeHistory(nextHistory, nextRevision);
      this.onStateChange?.(structuredClone(nextState), event);
      this.onHistoryChange?.(summary);
      return { ok: true, state: structuredClone(nextState) };
    });
  }
}
