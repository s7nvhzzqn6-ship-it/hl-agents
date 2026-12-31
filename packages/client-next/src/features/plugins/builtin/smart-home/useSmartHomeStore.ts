import { useCallback, useEffect, useRef, useState } from "react";
import type {
  PluginRuntimeStatus,
  SmartHomeAddDeviceInput,
  SmartHomeAddDeviceResult,
  SmartHomeAddRoomInput,
  SmartHomeAddRoomResult,
  SmartHomeDevice,
  SmartHomeDeviceChangedEvent,
  SmartHomeDeviceEditPatch,
  SmartHomeDevicePatch,
  SmartHomeHistoryActionResult,
  SmartHomeHistoryChangedEvent,
  SmartHomeHistorySummary,
  SmartHomeRemoveDeviceResult,
  SmartHomeRemoveRoomResult,
  SmartHomeRoom,
  SmartHomeRoomPatch,
  SmartHomeState,
  SmartHomeStateChangedEvent,
  SmartHomeStructuralBaseResult,
  SmartHomeUpdateDeviceResult,
  SmartHomeUpdateRoomResult,
} from "@hl/contracts";
import { toast } from "../../../../ui/overlays/index.ts";
import { usePluginEvent, usePluginInvoke, usePluginStatus } from "../../bridge.tsx";
import {
  VERSION_CONFLICT_MESSAGE,
  applyDevicePatch,
  errorMessage,
  sanitizeDevice,
  sanitizeState,
  upsertDevice,
} from "./helpers.ts";

export interface StructuralActionOutcome {
  ok: boolean;
  message?: string;
}

export interface DeviceActionOutcome extends StructuralActionOutcome {
  device?: SmartHomeDevice;
}

export interface RoomActionOutcome extends StructuralActionOutcome {
  room?: SmartHomeRoom;
}

export type AddDeviceInput = Omit<SmartHomeAddDeviceInput, "expectedRevision">;
export type AddRoomInput = Omit<SmartHomeAddRoomInput, "expectedRevision">;

type LoadMode = "initial" | "refresh";
type StructuralOutcome<T> = { ok: true; result: T } | { ok: false; message: string };

const BUSY_MESSAGE = "正在处理上一个布局操作，请稍候";
const EMPTY_DEVICES: SmartHomeDevice[] = [];

function sanitizeHistory(raw: unknown): SmartHomeHistorySummary | null {
  if (!raw || typeof raw !== "object") return null;
  const h = raw as Partial<SmartHomeHistorySummary>;
  const revision = h.structuralRevision;
  return {
    structuralRevision: typeof revision === "number" && Number.isFinite(revision) ? revision : 0,
    canUndo: h.canUndo === true,
    canRedo: h.canRedo === true,
    undoLabel: typeof h.undoLabel === "string" ? h.undoLabel : undefined,
    redoLabel: typeof h.redoLabel === "string" ? h.redoLabel : undefined,
  };
}

function errorCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

/**
 * 智能家居状态仓库：初始加载、事件同步、设备控制乐观更新与结构编辑单飞队列。
 * 状态（state/history）与视图层解耦，方便 ui 层只关注选择与弹窗状态。
 */
export function useSmartHomeStore() {
  const invoke = usePluginInvoke();
  const invokeRef = useRef(invoke);
  invokeRef.current = invoke;
  const status = usePluginStatus();

  const [state, setState] = useState<SmartHomeState | null>(null);
  const stateRef = useRef<SmartHomeState | null>(null);
  const [history, setHistory] = useState<SmartHomeHistorySummary | null>(null);
  const historyRef = useRef<SmartHomeHistorySummary | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [structuralBusy, setStructuralBusy] = useState(false);
  const structuralBusyRef = useRef(false);
  const appliedRevisionRef = useRef<number>(-1);

  /* ------------------------------ 加载与刷新 ------------------------------ */

  const loadStateRef = useRef<(mode: LoadMode) => Promise<void>>(async () => {});
  const loadState = useCallback((mode: LoadMode) => loadStateRef.current(mode), []);
  const loadInFlightRef = useRef(false);
  const queuedRefreshRef = useRef(false);

  loadStateRef.current = async (mode) => {
    if (loadInFlightRef.current) {
      if (mode === "refresh") queuedRefreshRef.current = true;
      return;
    }
    loadInFlightRef.current = true;
    if (mode === "initial") {
      setLoadError(null);
      if (!stateRef.current) setPhase("loading");
    }
    let succeeded = false;
    try {
      const [rawState, rawHistory] = await Promise.allSettled([
        invokeRef.current<SmartHomeState>("getState"),
        invokeRef.current<SmartHomeHistorySummary>("getHistory"),
      ]);
      if (rawState.status !== "fulfilled") throw rawState.reason;
      const next = sanitizeState(rawState.value);
      if (!next) throw new Error("插件返回的状态数据格式不正确");
      stateRef.current = next;
      setState(next);
      if (rawHistory.status === "fulfilled") {
        const nextHistory = sanitizeHistory(rawHistory.value);
        historyRef.current = nextHistory;
        setHistory(nextHistory);
      } else {
        historyRef.current = null;
        setHistory(null);
      }
      setPhase("ready");
      setLoadError(null);
      succeeded = true;
    } catch (error) {
      if (!stateRef.current) {
        setPhase("error");
        setLoadError(errorMessage(error));
      }
    } finally {
      loadInFlightRef.current = false;
      const queued = queuedRefreshRef.current;
      queuedRefreshRef.current = false;
      // 成功返回的状态已经足够新，丢弃排队中的刷新；失败则补一次刷新（例如插件刚恢复 ready）
      if (queued && !succeeded) void loadStateRef.current("refresh");
    }
  };

  const startedRef = useRef(false);
  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    void loadState("initial");
  }, [loadState]);

  // 插件从非 ready 恢复为 ready 时静默重拉一次状态与历史
  const prevStatusRef = useRef<PluginRuntimeStatus | null>(null);
  useEffect(() => {
    const previous = prevStatusRef.current;
    prevStatusRef.current = status;
    if (status === "ready" && previous !== null && previous !== "ready") {
      void loadState("refresh");
    }
  }, [status, loadState]);

  const reload = useCallback(() => loadStateRef.current(stateRef.current ? "refresh" : "initial"), []);

  /* ------------------------------ 事件订阅 ------------------------------ */

  usePluginEvent<SmartHomeDeviceChangedEvent>("device.changed", (payload) => {
    const current = stateRef.current;
    if (!current) return;
    const incoming: unknown = payload && typeof payload === "object" ? payload.device : undefined;
    if (!incoming || typeof incoming !== "object") return;
    const incomingId = (incoming as { id?: unknown }).id;
    const existing =
      typeof incomingId === "string" ? current.devices.find((device) => device.id === incomingId) : undefined;
    const fallbackRoomId = existing?.roomId ?? current.layout.rooms[0]?.id ?? "";
    const device = sanitizeDevice(incoming, fallbackRoomId);
    if (!device) return;
    const devices = upsertDevice(current.devices, device);
    if (devices === current.devices) return;
    const next: SmartHomeState = { ...current, devices };
    stateRef.current = next;
    setState(next);
  });

  usePluginEvent<SmartHomeStateChangedEvent>("state.changed", (payload) => {
    if (!payload || typeof payload !== "object") return;
    const revision = payload.structuralRevision;
    if (typeof revision !== "number" || !Number.isFinite(revision)) return;
    const currentRevision = stateRef.current?.structuralRevision ?? 0;
    if (revision <= currentRevision) return;
    if (revision === appliedRevisionRef.current) return;
    if (structuralBusyRef.current) return;
    void loadState("refresh");
  });

  usePluginEvent<SmartHomeHistoryChangedEvent>("history.changed", (payload) => {
    const next = sanitizeHistory(payload);
    if (!next) return;
    historyRef.current = next;
    setHistory(next);
  });

  /* ------------------------------ 设备控制（乐观更新，不计入历史） ------------------------------ */

  const seqRef = useRef<Map<string, number>>(new Map());
  const setDevice = useCallback(
    async (deviceId: string, patch: SmartHomeDevicePatch): Promise<string | null> => {
      const current = stateRef.current;
      const existing = current?.devices.find((device) => device.id === deviceId);
      if (!current || !existing) return "设备不存在或状态尚未加载";
      const seq = (seqRef.current.get(deviceId) ?? 0) + 1;
      seqRef.current.set(deviceId, seq);

      // 乐观更新
      const optimistic = applyDevicePatch(existing, patch);
      const optimisticState: SmartHomeState = {
        ...current,
        devices: upsertDevice(current.devices, optimistic),
      };
      stateRef.current = optimisticState;
      setState(optimisticState);

      try {
        const result = await invokeRef.current<{ device: SmartHomeDevice }>("setDevice", { deviceId, patch });
        if (seqRef.current.get(deviceId) === seq) {
          const confirmedRaw: unknown = result && typeof result === "object" ? result.device : undefined;
          const confirmed = sanitizeDevice(confirmedRaw, existing.roomId);
          if (confirmed) {
            const latest = stateRef.current;
            if (latest) {
              const devices = upsertDevice(latest.devices, confirmed);
              if (devices !== latest.devices) {
                const next: SmartHomeState = { ...latest, devices };
                stateRef.current = next;
                setState(next);
              }
            }
          }
        }
        return null;
      } catch (error) {
        if (seqRef.current.get(deviceId) !== seq) {
          // 已有更新的请求接管该设备，静默对账即可
          void loadState("refresh");
          return null;
        }
        const latest = stateRef.current;
        if (latest) {
          const devices = upsertDevice(latest.devices, existing);
          if (devices !== latest.devices) {
            const next: SmartHomeState = { ...latest, devices };
            stateRef.current = next;
            setState(next);
          }
        }
        const message = errorMessage(error);
        toast.error(`操作失败：${message}`);
        return message;
      }
    },
    [loadState],
  );

  /* ------------------------------ 结构编辑（单飞队列） ------------------------------ */

  const runStructural = useCallback(
    async <T extends SmartHomeStructuralBaseResult>(
      method: string,
      buildParams: (expectedRevision: number) => unknown,
    ): Promise<StructuralOutcome<T>> => {
      if (structuralBusyRef.current) return { ok: false, message: BUSY_MESSAGE };
      const expectedRevision = stateRef.current?.structuralRevision ?? 0;
      structuralBusyRef.current = true;
      setStructuralBusy(true);
      try {
        const raw = await invokeRef.current<T>(method, buildParams(expectedRevision));
        const rawState: unknown = raw && typeof raw === "object" ? (raw as { state?: unknown }).state : undefined;
        const nextState = sanitizeState(rawState);
        if (!nextState) throw new Error("插件返回的状态数据格式不正确");
        stateRef.current = nextState;
        setState(nextState);
        appliedRevisionRef.current = nextState.structuralRevision ?? 0;
        const rawHistory: unknown = raw && typeof raw === "object" ? (raw as { history?: unknown }).history : undefined;
        const nextHistory = sanitizeHistory(rawHistory);
        if (nextHistory) {
          historyRef.current = nextHistory;
          setHistory(nextHistory);
        }
        setPhase("ready");
        setLoadError(null);
        return { ok: true, result: raw };
      } catch (error) {
        if (errorCode(error) === "SMART_HOME_VERSION_CONFLICT") {
          toast.error(VERSION_CONFLICT_MESSAGE);
          void loadState("refresh");
          return { ok: false, message: VERSION_CONFLICT_MESSAGE };
        }
        return { ok: false, message: errorMessage(error) };
      } finally {
        structuralBusyRef.current = false;
        setStructuralBusy(false);
      }
    },
    [loadState],
  );

  const addDevice = useCallback(
    async (input: AddDeviceInput): Promise<DeviceActionOutcome> => {
      const outcome = await runStructural<SmartHomeAddDeviceResult>("addDevice", (expectedRevision) => ({
        ...input,
        expectedRevision,
      }));
      if (!outcome.ok) return { ok: false, message: outcome.message };
      return { ok: true, device: outcome.result.device };
    },
    [runStructural],
  );

  const updateDevice = useCallback(
    async (deviceId: string, patch: SmartHomeDeviceEditPatch): Promise<DeviceActionOutcome> => {
      const outcome = await runStructural<SmartHomeUpdateDeviceResult>("updateDevice", (expectedRevision) => ({
        deviceId,
        patch,
        expectedRevision,
      }));
      if (!outcome.ok) return { ok: false, message: outcome.message };
      return { ok: true, device: outcome.result.device };
    },
    [runStructural],
  );

  const removeDevice = useCallback(
    async (deviceId: string): Promise<StructuralActionOutcome> => {
      const outcome = await runStructural<SmartHomeRemoveDeviceResult>("removeDevice", (expectedRevision) => ({
        deviceId,
        expectedRevision,
      }));
      return outcome.ok ? { ok: true } : { ok: false, message: outcome.message };
    },
    [runStructural],
  );

  const addRoom = useCallback(
    async (input: AddRoomInput): Promise<RoomActionOutcome> => {
      const outcome = await runStructural<SmartHomeAddRoomResult>("addRoom", (expectedRevision) => ({
        ...input,
        expectedRevision,
      }));
      if (!outcome.ok) return { ok: false, message: outcome.message };
      return { ok: true, room: outcome.result.room };
    },
    [runStructural],
  );

  const updateRoom = useCallback(
    async (roomId: string, patch: SmartHomeRoomPatch): Promise<RoomActionOutcome> => {
      const outcome = await runStructural<SmartHomeUpdateRoomResult>("updateRoom", (expectedRevision) => ({
        roomId,
        patch,
        expectedRevision,
      }));
      if (!outcome.ok) return { ok: false, message: outcome.message };
      return { ok: true, room: outcome.result.room };
    },
    [runStructural],
  );

  const removeRoom = useCallback(
    async (roomId: string): Promise<StructuralActionOutcome> => {
      const outcome = await runStructural<SmartHomeRemoveRoomResult>("removeRoom", (expectedRevision) => ({
        roomId,
        expectedRevision,
      }));
      return outcome.ok ? { ok: true } : { ok: false, message: outcome.message };
    },
    [runStructural],
  );

  const undo = useCallback(async (): Promise<StructuralActionOutcome> => {
    const outcome = await runStructural<SmartHomeHistoryActionResult>("undo", (expectedRevision) => ({
      expectedRevision,
    }));
    if (!outcome.ok) return { ok: false, message: outcome.message };
    const label = outcome.result?.undoneLabel;
    toast.success(label ? `已撤销：${label}` : "已撤销");
    return { ok: true };
  }, [runStructural]);

  const redo = useCallback(async (): Promise<StructuralActionOutcome> => {
    const outcome = await runStructural<SmartHomeHistoryActionResult>("redo", (expectedRevision) => ({
      expectedRevision,
    }));
    if (!outcome.ok) return { ok: false, message: outcome.message };
    const label = outcome.result?.redoneLabel;
    toast.success(label ? `已重做：${label}` : "已重做");
    return { ok: true };
  }, [runStructural]);

  const resetDefault = useCallback(async (): Promise<StructuralActionOutcome> => {
    const outcome = await runStructural<SmartHomeStructuralBaseResult>("resetDefault", (expectedRevision) => ({
      expectedRevision,
    }));
    return outcome.ok ? { ok: true } : { ok: false, message: outcome.message };
  }, [runStructural]);

  const devices = state?.devices ?? EMPTY_DEVICES;

  return {
    state,
    devices,
    history,
    phase,
    loadError,
    structuralBusy,
    reload,
    setDevice,
    addDevice,
    updateDevice,
    removeDevice,
    addRoom,
    updateRoom,
    removeRoom,
    undo,
    redo,
    resetDefault,
  };
}
