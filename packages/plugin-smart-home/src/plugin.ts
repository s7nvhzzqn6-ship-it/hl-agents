import type { z } from "zod";
import type {
  SmartHomeAddDeviceResult,
  SmartHomeAddRoomResult,
  SmartHomeDeviceChangedEvent,
  SmartHomeDeviceEditPatch,
  SmartHomeDeviceType,
  SmartHomeHistoryActionResult,
  SmartHomeRemoveDeviceResult,
  SmartHomeRemoveRoomResult,
  SmartHomeRoomPatch,
  SmartHomeState,
  SmartHomeStateChangedEvent,
  SmartHomeUpdateDeviceResult,
  SmartHomeUpdateRoomResult,
} from "@hl/contracts";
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
import { SmartHomeError } from "./errors.ts";
import {
  addDeviceInputSchema,
  addRoomInputSchema,
  removeDeviceInputSchema,
  removeRoomInputSchema,
  updateDevicePatchSchema,
  updateRoomPatchSchema,
  undoRedoInputSchema,
  zodErrorMessage,
} from "./schemas.ts";

const DEVICE_TYPES: readonly SmartHomeDeviceType[] = ["light", "plug", "ac", "curtain"];

function toolError(code: string, message: string): PluginToolResult {
  return {
    ok: false,
    content: message,
    error: { code, message, retryable: false },
  };
}

function requireParamsObject(params: unknown, method: string): Record<string, unknown> {
  if (!isRecord(params)) {
    throw new SmartHomeError("SMART_HOME_INVALID_ARGS", `${method} 参数必须是对象`);
  }
  return params;
}

function parseWithSchema<T extends z.ZodType>(
  schema: T,
  value: unknown,
): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new SmartHomeError("SMART_HOME_INVALID_ARGS", zodErrorMessage(result.error));
  }
  return result.data;
}

function requireExpectedRevision(value: unknown): number {
  if (value === undefined || value === null) {
    throw new SmartHomeError("SMART_HOME_INVALID_ARGS", "缺少 expectedRevision");
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new SmartHomeError("SMART_HOME_INVALID_ARGS", "expectedRevision 必须是非负整数");
  }
  return value;
}

function requireId(value: unknown, field: string, method: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new SmartHomeError("SMART_HOME_INVALID_ARGS", `${method} 缺少有效的 ${field}`);
  }
  return value.trim();
}

function assertAllowedKeys(
  params: Record<string, unknown>,
  allowed: readonly string[],
  method: string,
): void {
  const extra = Object.keys(params).filter((key) => !allowed.includes(key));
  if (extra.length > 0) {
    throw new SmartHomeError(
      "SMART_HOME_INVALID_ARGS",
      `${method} 不支持字段：${extra.join("、")}`,
    );
  }
}

/**
 * 创建智能家居插件定义（工具：list_devices / get_state / control；
 * uiApi：状态查询 + 设备/房间结构编辑 + 撤销重做；
 * 事件：device.changed / state.changed / history.changed）。
 */
export function createSmartHomePlugin(): PluginDefinition {
  let activeCtx: PluginCallContext | null = null;
  let backend: SmartHomeBackend | null = null;

  const createBackend = (ctx: PluginCallContext): SmartHomeBackend => {
    activeCtx = ctx;
    return new SimulatedBackend({
      dataDir: ctx.dataDir,
      log: (message) => ctx.log(message),
      onChange: (device) => {
        const payload: SmartHomeDeviceChangedEvent = { device };
        activeCtx?.emit("device.changed", payload);
      },
      onStateChange: (_state, event: SmartHomeStateChangedEvent) => {
        activeCtx?.emit("state.changed", event);
      },
      onHistoryChange: (summary) => {
        activeCtx?.emit("history.changed", summary);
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

  // ---------------------------------------------------------------------------
  // UI handlers
  // ---------------------------------------------------------------------------

  const uiGetState: PluginUiHandler = async (_params, ctx) => {
    const currentBackend = await backendFor(ctx);
    return currentBackend.getState();
  };

  const uiGetHistory: PluginUiHandler = async (_params, ctx) => {
    const currentBackend = await backendFor(ctx);
    return currentBackend.getHistory();
  };

  const uiSetDevice: PluginUiHandler = async (params, ctx) => {
    if (!isRecord(params)) {
      throw new SmartHomeError("SMART_HOME_INVALID_ARGS", "setDevice 参数必须是一个对象：{ deviceId, patch }");
    }
    const rawDeviceId = params.deviceId;
    if (typeof rawDeviceId !== "string" || !rawDeviceId.trim()) {
      throw new SmartHomeError("SMART_HOME_INVALID_ARGS", "setDevice 缺少有效的 deviceId");
    }
    const currentBackend = await backendFor(ctx);
    const result = await currentBackend.applyPatch(rawDeviceId.trim(), params.patch);
    if (!result.ok) {
      throw new SmartHomeError(result.code, result.message);
    }
    return { device: result.device };
  };

  const uiAddDevice: PluginUiHandler = async (params, ctx) => {
    const raw = requireParamsObject(params, "addDevice");
    const input = parseWithSchema(addDeviceInputSchema, raw);
    const revision = requireExpectedRevision(input.expectedRevision);
    const currentBackend = await backendFor(ctx);
    const result = await currentBackend.addDevice(input, revision);
    if (!result.ok) throw new SmartHomeError(result.code, result.message);
    const response: SmartHomeAddDeviceResult = {
      state: result.state,
      history: await currentBackend.getHistory(),
      device: result.device,
    };
    return response;
  };

  const uiUpdateDevice: PluginUiHandler = async (params, ctx) => {
    const raw = requireParamsObject(params, "updateDevice");
    assertAllowedKeys(raw, ["deviceId", "patch", "expectedRevision"], "updateDevice");
    const deviceId = requireId(raw.deviceId, "deviceId", "updateDevice");
    const patch: SmartHomeDeviceEditPatch = parseWithSchema(updateDevicePatchSchema, raw.patch);
    const revision = requireExpectedRevision(raw.expectedRevision);
    const currentBackend = await backendFor(ctx);
    const result = await currentBackend.updateDevice(deviceId, patch, revision);
    if (!result.ok) throw new SmartHomeError(result.code, result.message);
    const response: SmartHomeUpdateDeviceResult = {
      state: result.state,
      history: await currentBackend.getHistory(),
      device: result.device,
    };
    return response;
  };

  const uiRemoveDevice: PluginUiHandler = async (params, ctx) => {
    const raw = requireParamsObject(params, "removeDevice");
    const input = parseWithSchema(removeDeviceInputSchema, raw);
    const revision = requireExpectedRevision(input.expectedRevision);
    const currentBackend = await backendFor(ctx);
    const result = await currentBackend.removeDevice(input.deviceId, revision);
    if (!result.ok) throw new SmartHomeError(result.code, result.message);
    const response: SmartHomeRemoveDeviceResult = {
      state: result.state,
      history: await currentBackend.getHistory(),
      deviceId: result.deviceId,
    };
    return response;
  };

  const uiAddRoom: PluginUiHandler = async (params, ctx) => {
    const raw = requireParamsObject(params, "addRoom");
    const input = parseWithSchema(addRoomInputSchema, raw);
    const revision = requireExpectedRevision(input.expectedRevision);
    const currentBackend = await backendFor(ctx);
    const result = await currentBackend.addRoom(input, revision);
    if (!result.ok) throw new SmartHomeError(result.code, result.message);
    const response: SmartHomeAddRoomResult = {
      state: result.state,
      history: await currentBackend.getHistory(),
      room: result.room,
    };
    return response;
  };

  const uiUpdateRoom: PluginUiHandler = async (params, ctx) => {
    const raw = requireParamsObject(params, "updateRoom");
    assertAllowedKeys(raw, ["roomId", "patch", "expectedRevision"], "updateRoom");
    const roomId = requireId(raw.roomId, "roomId", "updateRoom");
    const patch: SmartHomeRoomPatch = parseWithSchema(updateRoomPatchSchema, raw.patch);
    const revision = requireExpectedRevision(raw.expectedRevision);
    const currentBackend = await backendFor(ctx);
    const result = await currentBackend.updateRoom(roomId, patch, revision);
    if (!result.ok) throw new SmartHomeError(result.code, result.message);
    const response: SmartHomeUpdateRoomResult = {
      state: result.state,
      history: await currentBackend.getHistory(),
      room: result.room,
    };
    return response;
  };

  const uiRemoveRoom: PluginUiHandler = async (params, ctx) => {
    const raw = requireParamsObject(params, "removeRoom");
    const input = parseWithSchema(removeRoomInputSchema, raw);
    const revision = requireExpectedRevision(input.expectedRevision);
    const currentBackend = await backendFor(ctx);
    const result = await currentBackend.removeRoom(input.roomId, revision);
    if (!result.ok) throw new SmartHomeError(result.code, result.message);
    const response: SmartHomeRemoveRoomResult = {
      state: result.state,
      history: await currentBackend.getHistory(),
      roomId: result.roomId,
    };
    return response;
  };

  const uiUndo: PluginUiHandler = async (params, ctx) => {
    const raw = requireParamsObject(params, "undo");
    const input = parseWithSchema(undoRedoInputSchema, raw);
    const revision = requireExpectedRevision(input.expectedRevision);
    const currentBackend = await backendFor(ctx);
    const result = await currentBackend.undo(revision);
    if (!result.ok) throw new SmartHomeError(result.code, result.message);
    const response: SmartHomeHistoryActionResult = {
      state: result.state,
      history: await currentBackend.getHistory(),
      undoneLabel: result.undoneLabel,
    };
    return response;
  };

  const uiRedo: PluginUiHandler = async (params, ctx) => {
    const raw = requireParamsObject(params, "redo");
    const input = parseWithSchema(undoRedoInputSchema, raw);
    const revision = requireExpectedRevision(input.expectedRevision);
    const currentBackend = await backendFor(ctx);
    const result = await currentBackend.redo(revision);
    if (!result.ok) throw new SmartHomeError(result.code, result.message);
    const response: SmartHomeHistoryActionResult = {
      state: result.state,
      history: await currentBackend.getHistory(),
      redoneLabel: result.redoneLabel,
    };
    return response;
  };

  const uiResetDefault: PluginUiHandler = async (params, ctx) => {
    const raw = requireParamsObject(params, "resetDefault");
    const input = parseWithSchema(undoRedoInputSchema, raw);
    const revision = requireExpectedRevision(input.expectedRevision);
    const currentBackend = await backendFor(ctx);
    const result = await currentBackend.resetDefault(revision);
    if (!result.ok) throw new SmartHomeError(result.code, result.message);
    return {
      state: result.state,
      history: await currentBackend.getHistory(),
    };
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
      getHistory: uiGetHistory,
      setDevice: uiSetDevice,
      addDevice: uiAddDevice,
      updateDevice: uiUpdateDevice,
      removeDevice: uiRemoveDevice,
      addRoom: uiAddRoom,
      updateRoom: uiUpdateRoom,
      removeRoom: uiRemoveRoom,
      undo: uiUndo,
      redo: uiRedo,
      resetDefault: uiResetDefault,
    },
  };
}
