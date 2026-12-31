import type { PluginManifest } from "@hl/agent-core";

export const SMART_HOME_PLUGIN_ID = "smart-home";

export const SMART_HOME_TOOL_NAMES = [
  "smart_home_list_devices",
  "smart_home_get_state",
  "smart_home_control",
] as const;

export const SMART_HOME_UI_API = [
  "getState",
  "getHistory",
  "setDevice",
  "addDevice",
  "updateDevice",
  "removeDevice",
  "addRoom",
  "updateRoom",
  "removeRoom",
  "undo",
  "redo",
  "resetDefault",
] as const;

const deviceSummaryProps = {
  deviceId: { type: "string", description: "设备 id，例如 living.ceiling；先调用 smart_home_list_devices 获取" },
  on: { type: "boolean", description: "开关状态" },
  brightness: { type: "number", description: "灯亮度 0–100（仅 light）" },
  colorTempK: { type: "number", description: "色温 2700–6500 K（仅 light）" },
  targetTemp: { type: "number", description: "空调目标温度 16–30 ℃（仅 ac）" },
  mode: { type: "string", enum: ["cool", "heat", "fan", "auto"], description: "空调模式（仅 ac）" },
  position: { type: "number", description: "窗帘开合度 0–100（仅 curtain）" },
} as const;

export const SMART_HOME_MANIFEST: PluginManifest = {
  schemaVersion: 2,
  id: SMART_HOME_PLUGIN_ID,
  name: "智能家居",
  version: "1.1.0",
  description: "3D 户型可视化与模拟家居设备控制（灯、插座、空调、窗帘）",
  icon: "home",
  permissions: [{ kind: "tools", names: [...SMART_HOME_TOOL_NAMES] }],
  contributes: {
    tools: [
      {
        name: "smart_home_list_devices",
        description: "列出智能家居设备及其当前状态，可按房间、设备类型或开关状态筛选。",
        inputSchema: {
          type: "object",
          properties: {
            room: { type: "string", description: "房间 id 或名称，例如 living / 客厅" },
            type: { type: "string", enum: ["light", "plug", "ac", "curtain"], description: "设备类型" },
            on: { type: "boolean", description: "只列出当前开/关状态匹配的设备" },
          },
        },
        risk: "read",
        idempotent: true,
      },
      {
        name: "smart_home_get_state",
        description: "获取智能家居完整状态（户型、房间与全部设备），或指定设备的详情。",
        inputSchema: {
          type: "object",
          properties: {
            deviceId: { type: "string", description: "可选：只返回该设备" },
          },
        },
        risk: "read",
        idempotent: true,
      },
      {
        name: "smart_home_control",
        description:
          "控制一个智能家居设备：开关、灯亮度/色温、空调温度/模式、窗帘开合度。修改前先用 smart_home_list_devices 确认设备 id 与类型。",
        inputSchema: {
          type: "object",
          properties: deviceSummaryProps,
          required: ["deviceId"],
        },
        risk: "write",
        idempotent: true,
      },
    ],
    promptSection:
      "智能家居：用户提到房间里的灯、空调、窗帘、插座或家居场景时，使用 smart_home_* 工具。先用 smart_home_list_devices 查设备 id 与类型，再用 smart_home_control 控制（每次只改一个设备，字段必须与设备类型匹配）。用户界面上的 3D 家居会实时同步你的操作。",
    ui: { mode: "component", entry: "smart-home", title: "智能家居" },
    uiApi: [...SMART_HOME_UI_API],
  },
  timeouts: { toolMs: 15_000, uiMs: 10_000 },
};
