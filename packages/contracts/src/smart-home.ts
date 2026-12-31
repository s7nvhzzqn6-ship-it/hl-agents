/** 智能家居插件（内置第一个应用型插件）前后端共享 DTO。 */

export type SmartHomeDeviceType = "light" | "plug" | "ac" | "curtain";

export type SmartHomeMount = "ceiling" | "wall" | "floor";

export type SmartHomeAcMode = "cool" | "heat" | "fan" | "auto";

export interface SmartHomeFurniture {
  kind: "sofa" | "table" | "bed" | "desk" | "counter" | "fridge" | "toilet" | "sink" | "wardrobe" | "tv" | "rug";
  x: number;
  z: number;
  width: number;
  depth: number;
  height?: number;
  rotation?: number;
}

export interface SmartHomeRoom {
  id: string;
  name: string;
  x: number;
  z: number;
  width: number;
  depth: number;
  color?: string;
  furniture?: SmartHomeFurniture[];
}

export interface SmartHomeLayout {
  width: number;
  depth: number;
  wallHeight: number;
  rooms: SmartHomeRoom[];
}

interface SmartHomeDeviceBase {
  id: string;
  name: string;
  roomId: string;
  /** 世界坐标（米）：x 向右、y 向上、z 向下（与窗帘开合度 position 区分） */
  worldPosition: [number, number, number];
  mount: SmartHomeMount;
}

export interface SmartHomeLightDevice extends SmartHomeDeviceBase {
  type: "light";
  on: boolean;
  /** 0–100 */
  brightness: number;
  /** 2700–6500 */
  colorTempK: number;
}

export interface SmartHomePlugDevice extends SmartHomeDeviceBase {
  type: "plug";
  on: boolean;
}

export interface SmartHomeAcDevice extends SmartHomeDeviceBase {
  type: "ac";
  on: boolean;
  /** 16–30 */
  targetTemp: number;
  mode: SmartHomeAcMode;
}

export interface SmartHomeCurtainDevice extends SmartHomeDeviceBase {
  type: "curtain";
  on: boolean;
  /** 0（全关）–100（全开） */
  position: number;
}

export type SmartHomeDevice =
  | SmartHomeLightDevice
  | SmartHomePlugDevice
  | SmartHomeAcDevice
  | SmartHomeCurtainDevice;

export interface SmartHomeState {
  version: number;
  layout: SmartHomeLayout;
  devices: SmartHomeDevice[];
  updatedAt: number;
}

/** 控制设备的补丁：按设备类型只接受对应字段 */
export interface SmartHomeDevicePatch {
  on?: boolean;
  brightness?: number;
  colorTempK?: number;
  targetTemp?: number;
  mode?: SmartHomeAcMode;
  position?: number;
}

export interface SmartHomeDeviceChangedEvent {
  device: SmartHomeDevice;
}
