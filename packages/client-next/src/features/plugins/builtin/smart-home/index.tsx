import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  PluginRuntimeStatus,
  SmartHomeDevice,
  SmartHomeDevicePatch,
  SmartHomeDeviceType,
  SmartHomeRoomPatch,
} from "@hl/contracts";
import { Home, RefreshCw, TriangleAlert } from "lucide-react";
import { Badge, Button, ErrorState, LoadingState } from "../../../../ui/kit/index.ts";
import { toast } from "../../../../ui/overlays/index.ts";
import { usePluginBridge, usePluginStatus } from "../../bridge.tsx";
import { DeviceControlPanel, DeviceList } from "./DeviceControls.tsx";
import {
  AddDeviceModal,
  AddRoomModal,
  DeviceEditPanel,
  RestoreDefaultConfirm,
  RoomEditPanel,
  type AddDeviceFormInput,
  type AddRoomFormInput,
  type EditActionResult,
} from "./EditPanels.tsx";
import {
  EditHintBar,
  EditToolbar,
  PlacementBanner,
  type EditToolbarProps,
} from "./EditToolbar.tsx";
import { SceneErrorBoundary } from "./SceneErrorBoundary.tsx";
import { SmartHomeScene, type SceneViewRequest } from "./SmartHomeScene.tsx";
import {
  DEVICE_TYPE_LABEL,
  VERSION_CONFLICT_MESSAGE,
  computeOverviewView,
  computeRoomView,
  computeTopView,
  defaultDeviceY,
  detectWebGLSupport,
  deviceIsActive,
  type ViewPose,
} from "./helpers.ts";
import { useSmartHomeStore } from "./useSmartHomeStore.ts";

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

function notifyActionFailure(result: { ok: boolean; message?: string }): void {
  if (!result.ok && result.message && result.message !== VERSION_CONFLICT_MESSAGE) {
    toast.error(result.message);
  }
}

function noop(): void {}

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
  const status = usePluginStatus();

  const {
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
  } = useSmartHomeStore();

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [roomFilter, setRoomFilter] = useState<string | null>(null);
  const [controlError, setControlError] = useState<ControlError | null>(null);
  const [view, setView] = useState<SceneViewRequest | null>(null);
  const viewNonceRef = useRef(0);
  const [sceneKey, setSceneKey] = useState(0);
  const [fallback, setFallback] = useState<FallbackState | null>(() =>
    detectWebGLSupport() ? null : { reason: "unsupported" },
  );

  // 编辑模式状态
  const [editMode, setEditMode] = useState(false);
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const [placementType, setPlacementType] = useState<SmartHomeDeviceType | null>(null);
  const [addingRoomOpen, setAddingRoomOpen] = useState(false);
  const [addingDeviceOpen, setAddingDeviceOpen] = useState(false);
  const [restoreDefaultOpen, setRestoreDefaultOpen] = useState(false);

  /* ------------------------------ 派生数据与选中清理 ------------------------------ */

  const layout = state?.layout ?? null;

  const selectedDevice = useMemo(
    () => (selectedId ? devices.find((device) => device.id === selectedId) ?? null : null),
    [devices, selectedId],
  );
  const selectedRoom = useMemo(
    () => (selectedRoomId && layout ? layout.rooms.find((room) => room.id === selectedRoomId) ?? null : null),
    [layout, selectedRoomId],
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
    if (selectedRoomId && state && !state.layout.rooms.some((room) => room.id === selectedRoomId)) {
      setSelectedRoomId(null);
    }
  }, [state, selectedRoomId]);

  useEffect(() => {
    if (roomFilter && state && !state.layout.rooms.some((room) => room.id === roomFilter)) {
      setRoomFilter(null);
    }
  }, [state, roomFilter]);

  useEffect(() => {
    if (placementType && state && state.layout.rooms.length === 0) setPlacementType(null);
  }, [state, placementType]);

  /* ------------------------------ 相机与选择交互 ------------------------------ */

  const pushView = useCallback((pose: ViewPose) => {
    viewNonceRef.current += 1;
    setView({ target: pose.target, position: pose.position, nonce: viewNonceRef.current });
  }, []);

  const handleResetView = useCallback(() => {
    if (!state) return;
    pushView(computeOverviewView(state.layout));
  }, [pushView, state]);

  const handleTopView = useCallback(() => {
    if (!state) return;
    pushView(computeTopView(state.layout));
  }, [pushView, state]);

  const handleSelectDevice = (deviceId: string) => {
    setSelectedId(deviceId);
    setSelectedRoomId(null);
    setControlError(null);
    const device = state?.devices.find((item) => item.id === deviceId);
    if (device) {
      setRoomFilter((previous) => (previous !== null && device.roomId !== previous ? null : previous));
    }
  };

  const handleSceneSelect = (deviceId: string | null) => {
    if (deviceId === null) {
      setSelectedId(null);
      setControlError(null);
      if (editMode) setSelectedRoomId(null);
      return;
    }
    handleSelectDevice(deviceId);
  };

  const handleEditSelectRoom = (roomId: string | null) => {
    setSelectedRoomId(roomId);
    if (roomId !== null) {
      setSelectedId(null);
      setControlError(null);
    }
  };

  const handleSelectRoom = (roomId: string | null) => {
    if (editMode) {
      handleEditSelectRoom(roomId);
      return;
    }
    if (!state) return;
    const overview = () => pushView(computeOverviewView(state.layout));
    if (roomId === null) {
      setRoomFilter(null);
      setControlError(null);
      overview();
      return;
    }
    const room = state.layout.rooms.find((item) => item.id === roomId);
    if (!room) return;
    if (roomFilter === roomId) {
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
      const device = state.devices.find((item) => item.id === id);
      return device && device.roomId === roomId ? id : null;
    });
  };

  const handleEditModeChange = (next: boolean) => {
    setEditMode(next);
    if (!next) {
      setPlacementType(null);
      setSelectedRoomId(null);
    }
  };

  /* ------------------------------ 设备控制 ------------------------------ */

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

  /* ------------------------------ 结构编辑动作 ------------------------------ */

  const handlePickDevice = (type: SmartHomeDeviceType) => {
    if (!state || state.layout.rooms.length === 0) {
      toast.error("请先添加房间");
      return;
    }
    setPlacementType(type);
  };

  const handleOpenAddDeviceForm = () => {
    setPlacementType(null);
    setAddingDeviceOpen(true);
  };

  const handlePlaceDevice = (roomId: string | null, type: SmartHomeDeviceType, x: number, z: number) => {
    if (!state) return;
    if (!roomId) {
      toast.error("请点击房间地面放置设备");
      return;
    }
    const room = state.layout.rooms.find((item) => item.id === roomId);
    if (!room) {
      toast.error("未找到目标房间");
      return;
    }
    const worldPosition: [number, number, number] = [x, defaultDeviceY(type, state.layout.wallHeight), z];
    void addDevice({ roomId: room.id, type, worldPosition }).then((result) => {
      if (result.ok && result.device) {
        setPlacementType(null);
        setSelectedId(result.device.id);
        setSelectedRoomId(null);
        setControlError(null);
        toast.success(`已添加${DEVICE_TYPE_LABEL[type]}`);
      } else {
        notifyActionFailure(result);
      }
    });
  };

  const handleMoveDevice = (
    deviceId: string,
    worldPosition: [number, number, number],
    roomId: string,
  ) => {
    void updateDevice(deviceId, { roomId, worldPosition }).then((result) => {
      notifyActionFailure(result);
    });
  };

  const handleMoveRoom = (roomId: string, x: number, z: number) => {
    void updateRoom(roomId, { x, z }).then((result) => {
      notifyActionFailure(result);
    });
  };

  const handleAddRoomSubmit = async (input: AddRoomFormInput): Promise<EditActionResult> => {
    const result = await addRoom(input);
    if (result.ok && result.room) {
      setSelectedRoomId(result.room.id);
      setSelectedId(null);
      setControlError(null);
    }
    return result;
  };

  const handleAddDeviceSubmit = async (input: AddDeviceFormInput): Promise<EditActionResult> => {
    const result = await addDevice(input);
    if (result.ok && result.device) {
      setSelectedId(result.device.id);
      setSelectedRoomId(null);
      setControlError(null);
      setPlacementType(null);
    }
    return result;
  };

  const handleDeviceRename = async (deviceId: string, name: string): Promise<EditActionResult> => {
    return updateDevice(deviceId, { name });
  };

  const handleDeviceChangeRoom = async (
    device: SmartHomeDevice,
    roomId: string,
  ): Promise<EditActionResult> => {
    if (!state) return { ok: false, message: "状态尚未加载" };
    const room = state.layout.rooms.find((item) => item.id === roomId);
    if (!room) return { ok: false, message: "未找到目标房间" };
    const y = Number.isFinite(device.worldPosition[1])
      ? device.worldPosition[1]
      : defaultDeviceY(device.type, state.layout.wallHeight);
    const worldPosition: [number, number, number] = [
      room.x + room.width / 2,
      y,
      room.z + room.depth / 2,
    ];
    return updateDevice(device.id, { roomId, worldPosition });
  };

  const handleDeviceMove = async (
    device: SmartHomeDevice,
    x: number,
    z: number,
  ): Promise<EditActionResult> => {
    if (!state) return { ok: false, message: "状态尚未加载" };
    const y = Number.isFinite(device.worldPosition[1])
      ? device.worldPosition[1]
      : defaultDeviceY(device.type, state.layout.wallHeight);
    return updateDevice(device.id, { worldPosition: [x, y, z] });
  };

  const handleDeviceDelete = async (deviceId: string): Promise<EditActionResult> => {
    const result = await removeDevice(deviceId);
    if (result.ok) {
      setSelectedId(null);
      setControlError(null);
      toast.success("已删除设备");
    }
    return result;
  };

  const handleRoomApply = async (roomId: string, patch: SmartHomeRoomPatch): Promise<EditActionResult> => {
    return updateRoom(roomId, patch);
  };

  const handleRoomDelete = async (roomId: string): Promise<EditActionResult> => {
    const result = await removeRoom(roomId);
    if (result.ok) {
      setSelectedRoomId(null);
      toast.success("已删除房间");
    }
    return result;
  };

  const handleUndo = useCallback(async () => {
    notifyActionFailure(await undo());
  }, [undo]);

  const handleRedo = useCallback(async () => {
    notifyActionFailure(await redo());
  }, [redo]);

  const handleResetDefault = async (): Promise<EditActionResult> => {
    const result = await resetDefault();
    if (result.ok) {
      setSelectedId(null);
      setSelectedRoomId(null);
      setPlacementType(null);
      setRoomFilter(null);
      setControlError(null);
      toast.success("已恢复默认户型");
    } else {
      notifyActionFailure(result);
    }
    return result;
  };

  /* ------------------------------ 键盘快捷键 ------------------------------ */

  useEffect(() => {
    if (!editMode) return;
    const handler = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) return;
      }
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (mod && key === "z") {
        if (structuralBusy) return;
        if (event.shiftKey) {
          if (!history?.canRedo) return;
          event.preventDefault();
          void handleRedo();
        } else {
          if (!history?.canUndo) return;
          event.preventDefault();
          void handleUndo();
        }
        return;
      }
      if (mod && key === "y") {
        if (structuralBusy || !history?.canRedo) return;
        event.preventDefault();
        void handleRedo();
        return;
      }
      if (event.key === "Escape") {
        if (placementType) {
          event.preventDefault();
          setPlacementType(null);
          return;
        }
        if (selectedRoomId) {
          event.preventDefault();
          setSelectedRoomId(null);
        }
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [editMode, placementType, selectedRoomId, history, structuralBusy, handleUndo, handleRedo]);

  /* ------------------------------ 3D 降级 ------------------------------ */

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
  const hasRooms = (layout?.rooms.length ?? 0) > 0;

  const toolbarCommon: Omit<EditToolbarProps, "onResetView" | "onTopView" | "placementEnabled"> = {
    editMode,
    onEditModeChange: handleEditModeChange,
    busy: structuralBusy,
    canUndo: history?.canUndo ?? false,
    canRedo: history?.canRedo ?? false,
    undoLabel: history?.undoLabel,
    redoLabel: history?.redoLabel,
    onUndo: () => void handleUndo(),
    onRedo: () => void handleRedo(),
    onAddRoom: () => setAddingRoomOpen(true),
    onPickDevice: handlePickDevice,
    onOpenAddDeviceForm: handleOpenAddDeviceForm,
    onRestoreDefault: () => setRestoreDefaultOpen(true),
    hasRooms,
    placementType,
  };

  const renderRightPanel = (): ReactNode => {
    if (editMode && selectedRoom) {
      const room = selectedRoom;
      return (
        <RoomEditPanel
          room={room}
          busy={structuralBusy}
          onApply={(patch) => handleRoomApply(room.id, patch)}
          onDelete={() => handleRoomDelete(room.id)}
        />
      );
    }
    if (selectedDevice) {
      const device = selectedDevice;
      return (
        <>
          {editMode ? (
            <div className="max-h-[55%] shrink-0 overflow-y-auto border-b border-[var(--hairline)]">
              <DeviceEditPanel
                device={device}
                rooms={layout?.rooms ?? []}
                busy={structuralBusy}
                onRename={(name) => handleDeviceRename(device.id, name)}
                onChangeRoom={(roomId) => handleDeviceChangeRoom(device, roomId)}
                onMove={(x, z) => handleDeviceMove(device, x, z)}
                onDelete={() => handleDeviceDelete(device.id)}
              />
            </div>
          ) : null}
          <DeviceControlPanel
            device={device}
            roomName={selectedRoomName}
            onChange={(patch) => handleDeviceChange(device.id, patch)}
            onClose={closePanel}
            error={panelError}
            className="flex-1"
          />
        </>
      );
    }
    return (
      <DeviceControlPanel
        device={null}
        roomName=""
        onChange={noop}
        onClose={closePanel}
        error={null}
        className="flex-1"
      />
    );
  };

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
            onRetry={() => void reload()}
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
          <div className="ml-auto">
            <EditToolbar {...toolbarCommon} placementEnabled={false} />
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
            {renderRightPanel()}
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
                editMode={editMode}
                placementType={placementType}
                busy={structuralBusy}
                onSelectRoom={handleEditSelectRoom}
                onMoveDevice={handleMoveDevice}
                onMoveRoom={handleMoveRoom}
                onPlaceDevice={handlePlaceDevice}
              />
            </SceneErrorBoundary>
          </div>

          {/* 顶部工具条：标题 / 状态 / 模式与编辑操作 / 相机视角 */}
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
              <div className="pointer-events-auto ml-auto flex max-w-full flex-wrap items-center justify-end gap-1.5">
                <EditToolbar
                  {...toolbarCommon}
                  onResetView={handleResetView}
                  onTopView={handleTopView}
                />
              </div>
            </div>
            {status !== "ready" ? (
              <div className="pointer-events-auto max-w-md">
                <StatusBanner status={status} />
              </div>
            ) : null}
          </div>

          {placementType ? (
            <PlacementBanner type={placementType} onCancel={() => setPlacementType(null)} />
          ) : null}

          {state.layout.rooms.length === 0 ? (
            <div className="pointer-events-none absolute inset-x-0 bottom-12 z-20 flex justify-center">
              <span className="rounded-full border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--surface-1)_86%,transparent)] px-2.5 py-1 text-[11px] text-[var(--text-3)] shadow-sm backdrop-blur-sm">
                暂无房间，点击「添加房间」开始布置
              </span>
            </div>
          ) : null}

          <EditHintBar
            editMode={editMode}
            className="absolute bottom-2.5 right-3 z-20"
          />
        </section>

        <aside className="order-3 flex max-h-[40vh] min-h-0 flex-col overflow-hidden border-t border-[var(--hairline)] bg-[var(--surface-1)] lg:h-full lg:max-h-none lg:w-[300px] lg:shrink-0 lg:border-l lg:border-t-0 xl:w-[320px]">
          {renderRightPanel()}
        </aside>
      </div>
    );
  }

  const modals = state ? (
    <>
      <AddRoomModal
        open={addingRoomOpen}
        onOpenChange={setAddingRoomOpen}
        layout={state.layout}
        rooms={state.layout.rooms}
        busy={structuralBusy}
        onSubmit={handleAddRoomSubmit}
      />
      <AddDeviceModal
        open={addingDeviceOpen}
        onOpenChange={setAddingDeviceOpen}
        rooms={state.layout.rooms}
        layout={state.layout}
        defaultRoomId={selectedRoomId ?? selectedDevice?.roomId ?? null}
        busy={structuralBusy}
        onSubmit={handleAddDeviceSubmit}
      />
      <RestoreDefaultConfirm
        open={restoreDefaultOpen}
        busy={structuralBusy}
        onOpenChange={setRestoreDefaultOpen}
        onConfirm={handleResetDefault}
      />
    </>
  ) : null;

  return (
    <div
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--canvas)] text-[var(--text-1)]"
      data-testid="smart-home-ui"
    >
      {content}
      {modals}
    </div>
  );
}
