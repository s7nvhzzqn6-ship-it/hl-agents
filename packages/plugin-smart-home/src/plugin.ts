import type { SmartHomeDeviceChangedEvent, SmartHomeDeviceType, SmartHomeState } from "@hl/contracts";
import {
  isRecord,
  type PluginCallContext,
  type PluginDefinition,
  type PluginToolHandler,
  type PluginToolResult,
  type PluginUiHandler,
} from "@hl/plugin-sdk";
import {
  SimulatedBackend,
  type SmartHomeBackend,
  type SmartHomeListFilter,
} from "./backend.ts";

const DEVICE_TYPES: readonly SmartHomeDeviceType[] = ["light", "plug", "ac", "curtain"];

function toolError(code: string, message: string): PluginToolResult {
  return {
    ok: false,
    content: message,
    error: { code, message, retryable: false },
  };
}

/**
 * 创建智能家居插件定义（工具：list_devices / get_state / control；
 * uiApi：getState / setDevice；事件：device.changed）。
 */
export function createSmartHomePlugin(): PluginDefinition {
  let activeCtx: PluginCallContext | null = null;
  let backend: SmartHomeBackend | null = null;

  const createBackend = (ctx: PluginCallContext): SmartHomeBackend => {
    activeCtx = ctx;
    return new SimulatedBackend({
      dataDir: ctx.dataDir,
      onChange: (device) => {
        const payload: SmartHomeDeviceChangedEvent = { device };
        activeCtx?.emit("device.changed", payload);
      },
    });
  };

  const backendFor = async (ctx: PluginCallContext): Promise<SmartHomeBackend> => {
    if (!backend) {
      backend = createBackend(ctx);
    } else if (activeCtx !== ctx) {
      activeCtx = ctx;
    }
    await backend.initialize();
    return backend;
  };

  const onInitialize = async (ctx: PluginCallContext): Promise<void> => {
    backend = createBackend(ctx);
    await backend.initialize();
  };

  const listDevices: PluginToolHandler = async (args, ctx) => {
    const filter: SmartHomeListFilter = {};
    if (args.room !== undefined) {
      if (typeof args.room !== "string") {
        return toolError("SMART_HOME_INVALID_ARGS", "参数「room」必须是字符串（房间 id 或名称，例如 living / 客厅）");
      }
      filter.room = args.room;
    }
    if (args.type !== undefined) {
      if (typeof args.type !== "string" || !DEVICE_TYPES.includes(args.type as SmartHomeDeviceType)) {
        return toolError("SMART_HOME_INVALID_ARGS", "参数「type」必须是 light、plug、ac、curtain 之一");
      }
      filter.type = args.type as SmartHomeDeviceType;
    }
    if (args.on !== undefined) {
      if (typeof args.on !== "boolean") {
        return toolError("SMART_HOME_INVALID_ARGS", "参数「on」必须是布尔值（true/false）");
      }
      filter.on = args.on;
    }

    const currentBackend = await backendFor(ctx);
    const state = await currentBackend.getState();
    const devices = await currentBackend.listDevices(filter);
    const roomNames = new Map(state.layout.rooms.map((room) => [room.id, room.name]));
    const enriched = devices.map((device) => ({
      ...device,
      roomName: roomNames.get(device.roomId) ?? device.roomId,
    }));
    return {
      ok: true,
      content: JSON.stringify({ count: enriched.length, devices: enriched }),
      meta: { devices: enriched },
    };
  };

  const getState: PluginToolHandler = async (args, ctx) => {
    const currentBackend = await backendFor(ctx);
    if (args.deviceId !== undefined) {
      if (typeof args.deviceId !== "string") {
        return toolError("SMART_HOME_INVALID_ARGS", "参数「deviceId」必须是字符串");
      }
      const deviceId = args.deviceId.trim();
      const device = await currentBackend.getDevice(deviceId);
      if (!device) {
        return toolError(
          "SMART_HOME_DEVICE_NOT_FOUND",
          `未找到设备「${deviceId}」，请先调用 smart_home_list_devices 查看可用设备`,
        );
      }
      return {
        ok: true,
        content: JSON.stringify(device),
        meta: { device },
      };
    }
    const state: SmartHomeState = await currentBackend.getState();
    return {
      ok: true,
      content: JSON.stringify(state),
      meta: { state },
    };
  };

  const controlDevice: PluginToolHandler = async (args, ctx) => {
    const rawDeviceId = args.deviceId;
    if (typeof rawDeviceId !== "string" || !rawDeviceId.trim()) {
      return toolError("SMART_HOME_INVALID_ARGS", "缺少设备 id：请提供 deviceId（可先调用 smart_home_list_devices 查询）");
    }
    const deviceId = rawDeviceId.trim();

    let patch: unknown;
    if (Object.prototype.hasOwnProperty.call(args, "patch")) {
      const extraKeys = Object.keys(args).filter((key) => key !== "deviceId" && key !== "patch");
      if (extraKeys.length > 0) {
        return toolError(
          "SMART_HOME_INVALID_ARGS",
          "请使用 { deviceId, patch: {...} } 或 { deviceId, ...字段 } 两种写法之一，不要混用",
        );
      }
      patch = args.patch;
    } else {
      const rest: Record<string, unknown> = { ...args };
      delete rest.deviceId;
      patch = rest;
    }

    const currentBackend = await backendFor(ctx);
    const result = await currentBackend.applyPatch(deviceId, patch);
    if (!result.ok) {
      return toolError(result.code, result.message);
    }
    const changed = isRecord(patch) ? patch : {};
    const device = result.device;
    return {
      ok: true,
      content: `已更新「${device.name}」：${JSON.stringify(changed)}`,
      meta: { device },
    };
  };

  const uiGetState: PluginUiHandler = async (_params, ctx) => {
    const currentBackend = await backendFor(ctx);
    return currentBackend.getState();
  };

  const uiSetDevice: PluginUiHandler = async (params, ctx) => {
    if (!isRecord(params)) {
      throw new Error("setDevice 参数必须是对象：{ deviceId, patch }");
    }
    const rawDeviceId = params.deviceId;
    if (typeof rawDeviceId !== "string" || !rawDeviceId.trim()) {
      throw new Error("setDevice 缺少有效的 deviceId");
    }
    const currentBackend = await backendFor(ctx);
    const result = await currentBackend.applyPatch(rawDeviceId.trim(), params.patch);
    if (!result.ok) {
      throw new Error(result.message);
    }
    return { device: result.device };
  };

  return {
    onInitialize,
    tools: {
      smart_home_list_devices: listDevices,
      smart_home_get_state: getState,
      smart_home_control: controlDevice,
    },
    ui: {
      getState: uiGetState,
      setDevice: uiSetDevice,
    },
  };
}
