import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  PluginRuntimeStatus,
  SmartHomeDevice,
  SmartHomeDeviceChangedEvent,
  SmartHomeDevicePatch,
  SmartHomeState,
} from "@hl/contracts";
import { Home, RefreshCw, RotateCcw, TriangleAlert } from "lucide-react";
import { Badge, Button, ErrorState, LoadingState } from "../../../../ui/kit/index.ts";
import { toast } from "../../../../ui/overlays/index.ts";
import { usePluginBridge, usePluginEvent, usePluginInvoke, usePluginStatus } from "../../bridge.tsx";
import { DeviceControlPanel, DeviceList } from "./DeviceControls.tsx";
import { SceneErrorBoundary } from "./SceneErrorBoundary.tsx";
import { SmartHomeScene, type SceneViewRequest } from "./SmartHomeScene.tsx";
import {
  applyDevicePatch,
  computeOverviewView,
  computeRoomView,
  detectWebGLSupport,
  deviceIsActive,
  errorMessage,
  sanitizeDevice,
  sanitizeState,
  upsertDevice,
  type ViewPose,
} from "./helpers.ts";

const EMPTY_DEVICES: SmartHomeDevice[] = [];

type StatusTone = "success" | "info" | "warning" | "danger" | "neutral";

const STATUS_META: Record<PluginRuntimeStatus, { label: string; tone: StatusTone }> = {
  ready: { label: "已连接", tone: "success" },
  starting: { label: "启动中", tone: "info" },
  restarting: { label: "重启中", tone: "warning" },
  failed: { label: "不可用", tone: "danger" },
  stopped: { label: "已停止", tone: "warning" },
};

type FallbackReason = "unsupported" | "error" | "context-lost";
interface FallbackState {
  reason: FallbackReason;
}

interface ControlError {
  deviceId: string;
  message: string;
}

function canvasBackground(theme: "light" | "dark"): string {
  return theme === "dark"
    ? "radial-gradient(120% 95% at 50% 0%, #2b2926 0%, #191817 55%, #111110 100%)"
    : "radial-gradient(120% 95% at 50% 0%, #ffffff 0%, #f1eee8 55%, #e4dfd5 100%)";
}

function StatusBanner({ status }: { status: PluginRuntimeStatus }) {
  const text =
    status === "starting" || status === "restarting"
      ? "插件重启中，界面数据可能不是最新"
      : "插件当前不可用，界面数据可能不是最新";
  return (
    <div
      role="status"
      className="flex items-start gap-1.5 rounded-lg border border-[color-mix(in_srgb,var(--warning)_35%,transparent)] bg-[color-mix(in_srgb,var(--warning)_14%,var(--surface-1))] px-2.5 py-1.5 text-[11.5px] leading-4 text-[var(--text-1)] shadow-sm"
    >
      <TriangleAlert size={13} className="mt-0.5 shrink-0 text-[var(--warning)]" />
      <span className="min-w-0">{text}</span>
    </div>
  );
}

export default function SmartHomePluginUi() {
  const bridge = usePluginBridge();
  const theme: "light" | "dark" = bridge.host.theme === "dark" ? "dark" : "light";
  const invoke = usePluginInvoke();
  const invokeRef = useRef(invoke);
  invokeRef.current = invoke;
  const status = usePluginStatus();

  const [state, setState] = useState<SmartHomeState | null>(null);
  const stateRef = useRef<SmartHomeState | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [roomFilter, setRoomFilter] = useState<string | null>(null);
  const roomFilterRef = useRef<string | null>(null);
  roomFilterRef.current = roomFilter;
  const [controlError, setControlError] = useState<ControlError | null>(null);
  const [view, setView] = useState<SceneViewRequest | null>(null);
  const viewNonceRef = useRef(0);
  const [sceneKey, setSceneKey] = useState(0);
  const [fallback, setFallback] = useState<FallbackState | null>(() =>
    detectWebGLSupport() ? null : { reason: "unsupported" },
  );

  /* ------------------------------ 数据加载与同步 ------------------------------ */

  type LoadMode = "initial" | "refresh";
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
      const raw = await invokeRef.current<SmartHomeState>("getState");
      const next = sanitizeState(raw);
      if (!next) throw new Error("插件返回的状态数据格式不正确");
      stateRef.current = next;
      setState(next);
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

  // 插件从非 ready 恢复为 ready 时静默重拉一次状态
  const prevStatusRef = useRef<PluginRuntimeStatus | null>(null);
  useEffect(() => {
    const previous = prevStatusRef.current;
    prevStatusRef.current = status;
    if (status === "ready" && previous !== null && previous !== "ready") {
      void loadState("refresh");
    }
  }, [status, loadState]);

  // AI 工具调用或其它客户端修改设备后，后端会广播 device.changed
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

  /* ------------------------------ 派生数据与选中清理 ------------------------------ */

  const devices = state?.devices ?? EMPTY_DEVICES;
  const layout = state?.layout ?? null;

  const selectedDevice = useMemo(
    () => (selectedId ? devices.find((device) => device.id === selectedId) ?? null : null),
    [devices, selectedId],
  );
  const effectiveRoomFilter = useMemo(() => {
    if (!state || !roomFilter) return null;
    return state.layout.rooms.some((room) => room.id === roomFilter) ? roomFilter : null;
  }, [state, roomFilter]);
  const focusedRoomName = useMemo(() => {
    if (!layout || !effectiveRoomFilter) return null;
    return layout.rooms.find((room) => room.id === effectiveRoomFilter)?.name ?? null;
  }, [layout, effectiveRoomFilter]);
  const activeCount = useMemo(() => devices.filter(deviceIsActive).length, [devices]);
  const roomNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const room of layout?.rooms ?? []) map.set(room.id, room.name);
    return map;
  }, [layout]);
  const selectedRoomName = selectedDevice ? roomNameById.get(selectedDevice.roomId) ?? "未分配房间" : "";
  const panelError =
    selectedDevice && controlError && controlError.deviceId === selectedDevice.id ? controlError.message : null;

  useEffect(() => {
    if (selectedId && state && !state.devices.some((device) => device.id === selectedId)) {
      setSelectedId(null);
      setControlError(null);
    }
  }, [state, selectedId]);

  useEffect(() => {
    if (roomFilter && state && !state.layout.rooms.some((room) => room.id === roomFilter)) {
      setRoomFilter(null);
    }
  }, [state, roomFilter]);

  /* ------------------------------ 交互回调 ------------------------------ */

  const pushView = useCallback((pose: ViewPose) => {
    viewNonceRef.current += 1;
    setView({ target: pose.target, position: pose.position, nonce: viewNonceRef.current });
  }, []);

  const handleResetView = useCallback(() => {
    const current = stateRef.current;
    if (!current) return;
    pushView(computeOverviewView(current.layout));
  }, [pushView]);

  const handleSelectDevice = useCallback((deviceId: string) => {
    setSelectedId(deviceId);
    setControlError(null);
    const current = stateRef.current;
    const device = current?.devices.find((item) => item.id === deviceId);
    if (device && roomFilterRef.current !== null && device.roomId !== roomFilterRef.current) {
      setRoomFilter(null);
    }
  }, []);

  const handleSceneSelect = useCallback(
    (deviceId: string | null) => {
      if (deviceId === null) {
        setSelectedId(null);
        setControlError(null);
      } else {
        handleSelectDevice(deviceId);
      }
    },
    [handleSelectDevice],
  );

  const handleSelectRoom = useCallback(
    (roomId: string | null) => {
      const current = stateRef.current;
      if (!current) return;
      const overview = () => pushView(computeOverviewView(current.layout));
      if (roomId === null) {
        setRoomFilter(null);
        setControlError(null);
        overview();
        return;
      }
      const room = current.layout.rooms.find((item) => item.id === roomId);
      if (!room) return;
      if (roomFilterRef.current === roomId) {
        setRoomFilter(null);
        setControlError(null);
        overview();
        return;
      }
      setRoomFilter(roomId);
      setControlError(null);
      pushView(computeRoomView(room));
      setSelectedId((id) => {
        if (!id) return id;
        const device = current.devices.find((item) => item.id === id);
        return device && device.roomId === roomId ? id : null;
      });
    },
    [pushView],
  );

  const handleDeviceChange = useCallback(
    (deviceId: string, patch: SmartHomeDevicePatch) => {
      void setDevice(deviceId, patch).then((message) => {
        setControlError((previous) => {
          if (message === null) {
            return previous && previous.deviceId === deviceId ? null : previous;
          }
          return { deviceId, message };
        });
      });
    },
    [setDevice],
  );

  const closePanel = useCallback(() => {
    setSelectedId(null);
    setControlError(null);
  }, []);

  const handleSceneError = useCallback(() => {
    setFallback({ reason: "error" });
  }, []);

  const handleWebglContextLost = useCallback(() => {
    setFallback({ reason: "context-lost" });
  }, []);

  const handleRetry3d = useCallback(() => {
    if (!detectWebGLSupport()) {
      setFallback({ reason: "unsupported" });
      return;
    }
    setSceneKey((key) => key + 1);
    setFallback(null);
  }, []);

  /* ------------------------------ 渲染 ------------------------------ */

  const statusMeta = STATUS_META[status];
  const summary = `共 ${devices.length} 台设备 · ${activeCount} 台开启`;

  let content: ReactNode;

  if (!state && phase !== "error") {
    content = <LoadingState className="flex-1" label="正在读取智能家居状态…" />;
  } else if (!state) {
    content = (
      <div className="flex min-h-0 flex-1 flex-col">
        {status !== "ready" ? (
          <div className="shrink-0 px-3 pt-3">
            <StatusBanner status={status} />
          </div>
        ) : null}
        <div className="flex flex-1 items-center justify-center p-4">
          <ErrorState
            title="无法加载智能家居状态"
            message={loadError ?? undefined}
            onRetry={() => void loadState("initial")}
          />
        </div>
      </div>
    );
  } else if (fallback) {
    content = (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="smart-home-fallback">
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-[var(--accent)]">
            <Home size={14} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-[12.5px] font-semibold text-[var(--text-1)]">智能家居</span>
              <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
            </div>
            <div className="truncate text-[10.5px] leading-4 text-[var(--text-3)]">
              {summary}
              {focusedRoomName ? ` · 聚焦 ${focusedRoomName}` : ""}
            </div>
          </div>
        </div>
        <div
          role="status"
          className="flex shrink-0 items-start gap-2 border-b border-[var(--hairline)] bg-[color-mix(in_srgb,var(--warning)_10%,var(--surface-1))] px-3 py-2 text-[11.5px] leading-4 text-[var(--text-2)]"
        >
          <TriangleAlert size={13} className="mt-0.5 shrink-0 text-[var(--warning)]" />
          <span className="min-w-0 flex-1">当前环境不支持 3D 渲染，已切换为列表控制</span>
          {fallback.reason !== "unsupported" ? (
            <Button variant="ghost" size="xs" icon={<RefreshCw size={12} />} onClick={handleRetry3d}>
              重试 3D
            </Button>
          ) : null}
        </div>
        {status !== "ready" ? (
          <div className="shrink-0 px-3 pt-2">
            <StatusBanner status={status} />
          </div>
        ) : null}
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden border-b border-[var(--hairline)] md:border-b-0 md:border-r">
            <DeviceList
              layout={state.layout}
              devices={state.devices}
              selectedId={selectedId}
              roomFilter={effectiveRoomFilter}
              onSelectDevice={handleSelectDevice}
              onSelectRoom={handleSelectRoom}
              className="flex-1"
            />
          </div>
          <div className="flex max-h-[52%] min-h-0 flex-col overflow-hidden border-t border-[var(--hairline)] md:max-h-none md:w-[340px] md:shrink-0 md:border-l md:border-t-0 lg:w-[360px]">
            <DeviceControlPanel
              device={selectedDevice}
              roomName={selectedRoomName}
              onChange={(patch) => {
                if (selectedDevice) handleDeviceChange(selectedDevice.id, patch);
              }}
              onClose={closePanel}
              error={panelError}
              className="flex-1"
            />
          </div>
        </div>
      </div>
    );
  } else {
    content = (
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <aside className="order-2 flex max-h-[32vh] min-h-0 flex-col overflow-hidden border-t border-[var(--hairline)] bg-[var(--surface-1)] lg:order-1 lg:h-full lg:max-h-none lg:w-[248px] lg:shrink-0 lg:border-r lg:border-t-0 xl:w-[268px]">
          <DeviceList
            layout={state.layout}
            devices={state.devices}
            selectedId={selectedId}
            roomFilter={effectiveRoomFilter}
            onSelectDevice={handleSelectDevice}
            onSelectRoom={handleSelectRoom}
            className="flex-1"
          />
        </aside>

        <section
          className="relative order-1 flex min-h-[180px] min-w-0 flex-1 flex-col overflow-hidden lg:order-2"
          style={{ background: canvasBackground(theme) }}
          onDoubleClick={(event) => {
            if ((event.target as HTMLElement).tagName === "CANVAS") handleResetView();
          }}
        >
          <div className="absolute inset-0">
            <SceneErrorBoundary key={sceneKey} onError={handleSceneError}>
              <SmartHomeScene
                layout={state.layout}
                devices={state.devices}
                selectedId={selectedId}
                focusedRoomId={effectiveRoomFilter}
                theme={theme}
                view={view}
                onSelect={handleSceneSelect}
                onWebglContextLost={handleWebglContextLost}
              />
            </SceneErrorBoundary>
          </div>

          {/* 左上角标题 / 状态 / 重置视角 */}
          <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex flex-col gap-2 p-2.5 sm:p-3">
            <div className="flex flex-wrap items-start gap-2">
              <div className="pointer-events-auto flex min-w-0 items-center gap-2 rounded-xl border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--surface-1)_88%,transparent)] px-2.5 py-1.5 shadow-sm backdrop-blur-sm">
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-[var(--accent)]">
                  <Home size={14} />
                </span>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[12px] font-semibold text-[var(--text-1)]">智能家居 · 3D 户型</span>
                    <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                  </div>
                  <div className="truncate text-[10.5px] leading-4 text-[var(--text-3)]">
                    {summary}
                    {focusedRoomName ? ` · 聚焦 ${focusedRoomName}` : ""}
                  </div>
                </div>
              </div>
              <div className="pointer-events-auto ml-auto flex flex-wrap items-center justify-end gap-1.5">
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<RotateCcw size={12} />}
                  className="bg-[color-mix(in_srgb,var(--surface-1)_88%,transparent)] backdrop-blur-sm"
                  title="重置相机到总览视角（也可双击场景）"
                  onClick={handleResetView}
                >
                  重置视角
                </Button>
              </div>
            </div>
            {status !== "ready" ? (
              <div className="pointer-events-auto max-w-md">
                <StatusBanner status={status} />
              </div>
            ) : null}
          </div>

          {state.layout.rooms.length === 0 ? (
            <div className="pointer-events-none absolute inset-x-0 bottom-12 z-20 flex justify-center">
              <span className="rounded-full border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--surface-1)_86%,transparent)] px-2.5 py-1 text-[11px] text-[var(--text-3)] shadow-sm backdrop-blur-sm">
                户型暂无房间数据
              </span>
            </div>
          ) : null}

          <div className="pointer-events-none absolute bottom-2.5 right-3 z-20 hidden items-center rounded-full border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--surface-1)_82%,transparent)] px-2.5 py-1 text-[10.5px] text-[var(--text-3)] shadow-sm backdrop-blur-sm sm:flex">
            拖拽旋转 · 滚轮缩放 · 右键平移 · 点击设备控制 · 双击重置视角
          </div>
        </section>

        {selectedDevice ? (
          <aside className="order-3 flex max-h-[40vh] min-h-0 flex-col overflow-hidden border-t border-[var(--hairline)] bg-[var(--surface-1)] lg:h-full lg:max-h-none lg:w-[300px] lg:shrink-0 lg:border-l lg:border-t-0 xl:w-[320px]">
            <DeviceControlPanel
              device={selectedDevice}
              roomName={selectedRoomName}
              onChange={(patch) => handleDeviceChange(selectedDevice.id, patch)}
              onClose={closePanel}
              error={panelError}
              className="flex-1"
            />
          </aside>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--canvas)] text-[var(--text-1)]"
      data-testid="smart-home-ui"
    >
      {content}
    </div>
  );
}
