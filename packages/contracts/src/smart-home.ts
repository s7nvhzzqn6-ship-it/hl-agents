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
  /** 状态文件 schema 版本；缺省按 1 处理并迁移 */
  schemaVersion?: number;
  version: number;
  /** 结构编辑版本：仅设备/房间增删改、撤销/重做、恢复默认递增；并发令牌 */
  structuralRevision?: number;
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

/** 编辑设备元信息（名称/所属房间/三维位置/安装方式）；与状态控制 patch 分开 */
export interface SmartHomeDeviceEditPatch {
  name?: string;
  roomId?: string;
  worldPosition?: [number, number, number];
  mount?: SmartHomeMount;
}

/** 编辑房间（重命名/颜色/位置/尺寸）；移动房间会带着房间内设备一起平移 */
export interface SmartHomeRoomPatch {
  name?: string;
  color?: string;
  x?: number;
  z?: number;
  width?: number;
  depth?: number;
}

export type SmartHomeStateChangedReason =
  | "addDevice"
  | "updateDevice"
  | "removeDevice"
  | "addRoom"
  | "updateRoom"
  | "removeRoom"
  | "undo"
  | "redo"
  | "reset";

/** 结构变更的轻量通知（不含整份 state，避免超过插件事件大小限制）；前端按 revision 合并刷新 getState */
export interface SmartHomeStateChangedEvent {
  structuralRevision: number;
  reason: SmartHomeStateChangedReason;
  entity?: { kind: "device" | "room"; id: string; action: "added" | "updated" | "removed" };
}

/** 撤销/重做可用性与栈顶动作标签 */
export interface SmartHomeHistorySummary {
  structuralRevision: number;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel?: string;
  redoLabel?: string;
}

export type SmartHomeHistoryChangedEvent = SmartHomeHistorySummary;

export interface SmartHomeAddDeviceInput {
  roomId: string;
  type: SmartHomeDeviceType;
  name?: string;
  worldPosition?: [number, number, number];
  expectedRevision?: number;
}

export interface SmartHomeAddRoomInput {
  name: string;
  x: number;
  z: number;
  width: number;
  depth: number;
  color?: string;
  expectedRevision?: number;
}

/** 结构 RPC 统一返回完整新状态 + 历史摘要 + 本次操作的实体 */
export interface SmartHomeStructuralBaseResult {
  state: SmartHomeState;
  history: SmartHomeHistorySummary;
}

export interface SmartHomeAddDeviceResult extends SmartHomeStructuralBaseResult {
  device: SmartHomeDevice;
}
export interface SmartHomeUpdateDeviceResult extends SmartHomeStructuralBaseResult {
  device: SmartHomeDevice;
}
export interface SmartHomeRemoveDeviceResult extends SmartHomeStructuralBaseResult {
  deviceId: string;
}
export interface SmartHomeAddRoomResult extends SmartHomeStructuralBaseResult {
  room: SmartHomeRoom;
}
export interface SmartHomeUpdateRoomResult extends SmartHomeStructuralBaseResult {
  room: SmartHomeRoom;
}
export interface SmartHomeRemoveRoomResult extends SmartHomeStructuralBaseResult {
  roomId: string;
}
export interface SmartHomeHistoryActionResult extends SmartHomeStructuralBaseResult {
  undoneLabel?: string;
  redoneLabel?: string;
}

export type SmartHomeErrorCode =
  | "SMART_HOME_INVALID_ARGS"
  | "SMART_HOME_INVALID_PATCH"
  | "SMART_HOME_DEVICE_NOT_FOUND"
  | "SMART_HOME_ROOM_NOT_FOUND"
  | "SMART_HOME_ROOM_OVERLAP"
  | "SMART_HOME_ROOM_NOT_EMPTY"
  | "SMART_HOME_VERSION_CONFLICT"
  | "SMART_HOME_NOTHING_TO_UNDO"
  | "SMART_HOME_NOTHING_TO_REDO"
  | "SMART_HOME_LIMIT_EXCEEDED";
