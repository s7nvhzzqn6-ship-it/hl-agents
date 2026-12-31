import { z } from "zod";
import type {
  SmartHomeAcMode,
  SmartHomeDeviceType,
  SmartHomeMount,
} from "@hl/contracts";

export const MAX_ROOMS = 40;
export const MAX_DEVICES = 200;

export const ROOM_PALETTE = [
  "#FFE8D6",
  "#E3F2FD",
  "#F3E5F5",
  "#DDF5E3",
  "#FFF3CD",
  "#D9F4F2",
  "#FFE0E8",
  "#EDF2D8",
] as const;

export const ROOM_LIMITS = {
  x: [0, 60],
  z: [0, 60],
  width: [1, 20],
  depth: [1, 20],
  nameMax: 20,
  layoutMax: 60,
} as const;

export const DEVICE_LIMITS = {
  nameMax: 40,
  light: { brightness: [0, 100], colorTempK: [2700, 6500] },
  ac: { targetTemp: [16, 30] },
  curtain: { position: [0, 100] },
  yMin: 0.05,
  yMaxOverWall: 0.3,
  floorThreshold: 0.8,
} as const;

export const DEVICE_DEFAULT_HEIGHTS: Record<SmartHomeDeviceType, number> = {
  light: 2.55,
  plug: 1.5,
  ac: 1.8,
  curtain: 1.7,
};

export const DEVICE_DEFAULT_MOUNTS: Record<SmartHomeDeviceType, SmartHomeMount> = {
  light: "ceiling",
  plug: "wall",
  ac: "wall",
  curtain: "wall",
};

export const DEVICE_LABELS: Record<SmartHomeDeviceType, string> = {
  light: "灯",
  plug: "插座",
  ac: "空调",
  curtain: "窗帘",
};

export type SmartHomeDefaultDeviceState =
  | { on: boolean; brightness: number; colorTempK: number }
  | { on: boolean }
  | { on: boolean; targetTemp: number; mode: SmartHomeAcMode }
  | { on: boolean; position: number };

export const DEVICE_DEFAULT_STATES = {
  light: { on: false, brightness: 80, colorTempK: 4000 },
  plug: { on: false },
  ac: { on: false, targetTemp: 25, mode: "cool" as const },
  curtain: { on: false, position: 0 },
} as const;

export function defaultDeviceState(type: SmartHomeDeviceType): SmartHomeDefaultDeviceState {
  return { ...DEVICE_DEFAULT_STATES[type] };
}

const deviceTypeValues = ["light", "plug", "ac", "curtain"] as const;
const acModeValues = ["cool", "heat", "fan", "auto"] as const;
const mountValues = ["ceiling", "wall", "floor"] as const;
const furnitureKindValues = [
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
] as const;

export const deviceTypeSchema = z.enum(deviceTypeValues, {
  error: "必须是 light、plug、ac、curtain 之一",
});
export const acModeSchema = z.enum(acModeValues, {
  error: "必须是 cool、heat、fan、auto 之一",
});
export const mountSchema = z.enum(mountValues, {
  error: "必须是 ceiling、wall、floor 之一",
});
export const furnitureKindSchema = z.enum(furnitureKindValues, {
  error: "不是支持的家具类型",
});

const finiteNumber = (message = "必须是有限数字") =>
  z.number({ error: message }).finite(message);

export const worldPositionSchema = z.tuple(
  [finiteNumber(), finiteNumber(), finiteNumber()],
  { error: "必须是 [x, y, z] 三个有限数字" },
);

const idSchema = z
  .string({ error: "必须是字符串" })
  .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, { error: "id 格式不合法（小写字母/数字/-/_，1–32 位）" });

export const roomNameSchema = z
  .string({ error: "房间名称必须是字符串" })
  .trim()
  .min(1, { error: "房间名称不能为空" })
  .max(ROOM_LIMITS.nameMax, { error: `房间名称最多 ${ROOM_LIMITS.nameMax} 个字符` });

export const deviceNameSchema = z
  .string({ error: "设备名称必须是字符串" })
  .trim()
  .min(1, { error: "设备名称不能为空" })
  .max(DEVICE_LIMITS.nameMax, { error: `设备名称最多 ${DEVICE_LIMITS.nameMax} 个字符` });

export const colorSchema = z
  .string({ error: "颜色必须是字符串" })
  .regex(/^#[0-9a-fA-F]{6}$/, { error: "颜色必须是 #RRGGBB 格式" });

export const roomXSchema = finiteNumber("x 必须是有限数字").min(ROOM_LIMITS.x[0], {
  error: `x 需在 ${ROOM_LIMITS.x[0]}–${ROOM_LIMITS.x[1]} 之间`,
}).max(ROOM_LIMITS.x[1], {
  error: `x 需在 ${ROOM_LIMITS.x[0]}–${ROOM_LIMITS.x[1]} 之间`,
});
export const roomZSchema = finiteNumber("z 必须是有限数字").min(ROOM_LIMITS.z[0], {
  error: `z 需在 ${ROOM_LIMITS.z[0]}–${ROOM_LIMITS.z[1]} 之间`,
}).max(ROOM_LIMITS.z[1], {
  error: `z 需在 ${ROOM_LIMITS.z[0]}–${ROOM_LIMITS.z[1]} 之间`,
});
export const roomWidthSchema = finiteNumber("宽度必须是有限数字").min(ROOM_LIMITS.width[0], {
  error: `宽度需在 ${ROOM_LIMITS.width[0]}–${ROOM_LIMITS.width[1]} 之间`,
}).max(ROOM_LIMITS.width[1], {
  error: `宽度需在 ${ROOM_LIMITS.width[0]}–${ROOM_LIMITS.width[1]} 之间`,
});
export const roomDepthSchema = finiteNumber("深度必须是有限数字").min(ROOM_LIMITS.depth[0], {
  error: `深度需在 ${ROOM_LIMITS.depth[0]}–${ROOM_LIMITS.depth[1]} 之间`,
}).max(ROOM_LIMITS.depth[1], {
  error: `深度需在 ${ROOM_LIMITS.depth[0]}–${ROOM_LIMITS.depth[1]} 之间`,
});

export const furnitureSchema = z.strictObject({
  kind: furnitureKindSchema,
  x: finiteNumber(),
  z: finiteNumber(),
  width: finiteNumber("宽度必须是有限数字").positive("宽度必须大于 0"),
  depth: finiteNumber("深度必须是有限数字").positive("深度必须大于 0"),
  height: finiteNumber("高度必须是有限数字").positive("高度必须大于 0").optional(),
  rotation: finiteNumber("旋转角度必须是有限数字").optional(),
});

export const roomSchema = z.strictObject({
  id: idSchema,
  name: roomNameSchema,
  x: roomXSchema,
  z: roomZSchema,
  width: roomWidthSchema,
  depth: roomDepthSchema,
  color: colorSchema.optional(),
  furniture: z.array(furnitureSchema, { error: "家具列表必须是数组" }).max(60, {
    error: "家具数量过多",
  }).optional(),
});

export const layoutSchema = z.strictObject({
  width: finiteNumber("户型宽度必须是有限数字").min(5, { error: "户型宽度需在 5–60 之间" }).max(60, {
    error: "户型宽度需在 5–60 之间",
  }),
  depth: finiteNumber("户型深度必须是有限数字").min(5, { error: "户型深度需在 5–60 之间" }).max(60, {
    error: "户型深度需在 5–60 之间",
  }),
  wallHeight: finiteNumber("墙高必须是有限数字").min(2, { error: "墙高需在 2–6 之间" }).max(6, {
    error: "墙高需在 2–6 之间",
  }),
  rooms: z.array(roomSchema, { error: "房间列表必须是数组" }).max(MAX_ROOMS, {
    error: `房间数量不能超过 ${MAX_ROOMS} 个`,
  }),
});

const deviceBaseShape = {
  id: z.string({ error: "设备 id 必须是字符串" }).min(1, { error: "设备 id 不能为空" }),
  name: deviceNameSchema,
  roomId: z.string({ error: "房间 id 必须是字符串" }).min(1, { error: "房间 id 不能为空" }),
  worldPosition: worldPositionSchema,
  mount: mountSchema,
  on: z.boolean({ error: "开关状态必须是布尔值" }),
};

export const lightDeviceSchema = z.strictObject({
  ...deviceBaseShape,
  type: z.literal("light"),
  brightness: finiteNumber("亮度必须是有限数字").min(
    DEVICE_LIMITS.light.brightness[0],
    { error: `亮度需在 ${DEVICE_LIMITS.light.brightness[0]}–${DEVICE_LIMITS.light.brightness[1]} 之间` },
  ).max(DEVICE_LIMITS.light.brightness[1], {
    error: `亮度需在 ${DEVICE_LIMITS.light.brightness[0]}–${DEVICE_LIMITS.light.brightness[1]} 之间`,
  }),
  colorTempK: finiteNumber("色温必须是有限数字").min(
    DEVICE_LIMITS.light.colorTempK[0],
    { error: `色温需在 ${DEVICE_LIMITS.light.colorTempK[0]}–${DEVICE_LIMITS.light.colorTempK[1]}K 之间` },
  ).max(DEVICE_LIMITS.light.colorTempK[1], {
    error: `色温需在 ${DEVICE_LIMITS.light.colorTempK[0]}–${DEVICE_LIMITS.light.colorTempK[1]}K 之间`,
  }),
});

export const plugDeviceSchema = z.strictObject({
  ...deviceBaseShape,
  type: z.literal("plug"),
});

export const acDeviceSchema = z.strictObject({
  ...deviceBaseShape,
  type: z.literal("ac"),
  targetTemp: finiteNumber("目标温度必须是有限数字").min(
    DEVICE_LIMITS.ac.targetTemp[0],
    { error: `目标温度需在 ${DEVICE_LIMITS.ac.targetTemp[0]}–${DEVICE_LIMITS.ac.targetTemp[1]}℃ 之间` },
  ).max(DEVICE_LIMITS.ac.targetTemp[1], {
    error: `目标温度需在 ${DEVICE_LIMITS.ac.targetTemp[0]}–${DEVICE_LIMITS.ac.targetTemp[1]}℃ 之间`,
  }),
  mode: acModeSchema,
});

export const curtainDeviceSchema = z.strictObject({
  ...deviceBaseShape,
  type: z.literal("curtain"),
  position: finiteNumber("开合度必须是有限数字").min(
    DEVICE_LIMITS.curtain.position[0],
    { error: `开合度需在 ${DEVICE_LIMITS.curtain.position[0]}–${DEVICE_LIMITS.curtain.position[1]} 之间` },
  ).max(DEVICE_LIMITS.curtain.position[1], {
    error: `开合度需在 ${DEVICE_LIMITS.curtain.position[0]}–${DEVICE_LIMITS.curtain.position[1]} 之间`,
  }),
});

export const smartHomeDeviceSchema = z.discriminatedUnion("type", [
  lightDeviceSchema,
  plugDeviceSchema,
  acDeviceSchema,
  curtainDeviceSchema,
]);

export const smartHomeStateSchema = z.strictObject({
  schemaVersion: z.number({ error: "schemaVersion 必须是数字" }).int({ error: "schemaVersion 必须是整数" }).min(1, {
    error: "schemaVersion 必须 >= 1",
  }).optional(),
  version: z.number({ error: "version 必须是数字" }).int({ error: "version 必须是整数" }).min(0, {
    error: "version 必须 >= 0",
  }),
  structuralRevision: z.number({ error: "structuralRevision 必须是数字" }).int({
    error: "structuralRevision 必须是整数",
  }).min(0, { error: "structuralRevision 必须 >= 0" }).optional(),
  layout: layoutSchema,
  devices: z.array(smartHomeDeviceSchema, { error: "设备列表必须是数组" }).max(MAX_DEVICES, {
    error: `设备数量不能超过 ${MAX_DEVICES} 台`,
  }),
  updatedAt: finiteNumber("updatedAt 必须是有限数字"),
});

const expectedRevisionSchema = z.number({ error: "expectedRevision 必须是数字" }).int({
  error: "expectedRevision 必须是整数",
}).min(0, { error: "expectedRevision 必须 >= 0" }).optional();

export const addDeviceInputSchema = z.strictObject({
  roomId: z.string({ error: "roomId 必须是字符串" }).min(1, { error: "roomId 不能为空" }),
  type: deviceTypeSchema,
  name: deviceNameSchema.optional(),
  worldPosition: worldPositionSchema.optional(),
  expectedRevision: expectedRevisionSchema,
});

export const updateDevicePatchSchema = z
  .strictObject({
    name: deviceNameSchema.optional(),
    roomId: z.string({ error: "roomId 必须是字符串" }).min(1, { error: "roomId 不能为空" }).optional(),
    worldPosition: worldPositionSchema.optional(),
    mount: mountSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    error: "至少需要提供一个要修改的字段（name、roomId、worldPosition、mount）",
  });

export const addRoomInputSchema = z.strictObject({
  name: roomNameSchema,
  x: roomXSchema,
  z: roomZSchema,
  width: roomWidthSchema,
  depth: roomDepthSchema,
  color: colorSchema.optional(),
  expectedRevision: expectedRevisionSchema,
});

export const updateRoomPatchSchema = z
  .strictObject({
    name: roomNameSchema.optional(),
    color: colorSchema.optional(),
    x: roomXSchema.optional(),
    z: roomZSchema.optional(),
    width: roomWidthSchema.optional(),
    depth: roomDepthSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    error: "至少需要提供一个要修改的字段（name、color、x、z、width、depth）",
  });

export const removeDeviceInputSchema = z.strictObject({
  deviceId: z.string({ error: "deviceId 必须是字符串" }).min(1, { error: "deviceId 不能为空" }),
  expectedRevision: expectedRevisionSchema,
});

export const removeRoomInputSchema = z.strictObject({
  roomId: z.string({ error: "roomId 必须是字符串" }).min(1, { error: "roomId 不能为空" }),
  expectedRevision: expectedRevisionSchema,
});

export const undoRedoInputSchema = z.strictObject({
  expectedRevision: expectedRevisionSchema,
});

/** 把 zod 错误映射为中文提示：参数校验失败：<path> <message> */
export function zodErrorMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "参数校验失败";
  let message = issue.message;
  if (issue.code === "unrecognized_keys") {
    message = `包含未识别的字段：${issue.keys.join("、")}`;
  } else if (!/[\u4e00-\u9fff]/.test(message)) {
    // 兜底翻译常见英文默认错误
    if (issue.code === "invalid_type") {
      message = "类型不正确";
    } else if (issue.code === "too_small") {
      message = "取值过小";
    } else if (issue.code === "too_big") {
      message = "取值过大";
    } else if (issue.code === "invalid_value") {
      message = "取值不在允许范围内";
    }
  }
  const issuePath = issue.path.length > 0 ? issue.path.map((segment) => String(segment)).join(".") : "参数";
  return `参数校验失败：${issuePath} ${message}`;
}
