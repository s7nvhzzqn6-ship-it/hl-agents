import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import {
  AirVent,
  Blinds,
  Fan,
  Flame,
  Layers,
  Lightbulb,
  MousePointerClick,
  Plug,
  RefreshCw,
  Snowflake,
  X,
} from "lucide-react";
import type {
  SmartHomeAcDevice,
  SmartHomeAcMode,
  SmartHomeCurtainDevice,
  SmartHomeDevice,
  SmartHomeDevicePatch,
  SmartHomeDeviceType,
  SmartHomeLayout,
  SmartHomeLightDevice,
  SmartHomeRoom,
} from "@hl/contracts";
import { Badge, Button, Switch, cn } from "../../../../ui/kit/index.ts";
import {
  AC_MODES,
  AC_MODE_LABEL,
  AC_TEMP_MAX,
  AC_TEMP_MIN,
  BRIGHTNESS_MAX,
  BRIGHTNESS_MIN,
  COLOR_TEMP_MAX,
  COLOR_TEMP_MIN,
  CURTAIN_POSITION_MAX,
  CURTAIN_POSITION_MIN,
  DEVICE_TYPE_LABEL,
  colorTempLabel,
  deviceIsActive,
  deviceSummary,
  roomColor,
} from "./helpers.ts";

export function DeviceTypeIcon({ type, size = 14 }: { type: SmartHomeDeviceType; size?: number }) {
  switch (type) {
    case "light":
      return <Lightbulb size={size} />;
    case "plug":
      return <Plug size={size} />;
    case "ac":
      return <AirVent size={size} />;
    case "curtain":
      return <Blinds size={size} />;
  }
}

/* ------------------------------ 设备列表 ------------------------------ */

export interface DeviceListProps {
  layout: SmartHomeLayout;
  devices: SmartHomeDevice[];
  selectedId: string | null;
  roomFilter: string | null;
  onSelectDevice: (deviceId: string) => void;
  /** 传 null 表示选中「全部房间」 */
  onSelectRoom: (roomId: string | null) => void;
  className?: string;
}

export function DeviceList({
  layout,
  devices,
  selectedId,
  roomFilter,
  onSelectDevice,
  onSelectRoom,
  className,
}: DeviceListProps) {
  const roomEntries = useMemo(
    () => layout.rooms.map((room, index) => ({ room, color: roomColor(room, index) })),
    [layout.rooms],
  );
  const devicesByRoom = useMemo(() => {
    const map = new Map<string, SmartHomeDevice[]>();
    for (const device of devices) {
      const list = map.get(device.roomId);
      if (list) list.push(device);
      else map.set(device.roomId, [device]);
    }
    return map;
  }, [devices]);
  const knownRoomIds = useMemo(() => new Set(layout.rooms.map((room) => room.id)), [layout.rooms]);
  const orphanDevices = useMemo(
    () => devices.filter((device) => !knownRoomIds.has(device.roomId)),
    [devices, knownRoomIds],
  );
  const stats = useMemo(() => {
    const byRoom = new Map<string, { total: number; active: number }>();
    let activeAll = 0;
    for (const device of devices) {
      const stat = byRoom.get(device.roomId) ?? { total: 0, active: 0 };
      stat.total += 1;
      if (deviceIsActive(device)) {
        stat.active += 1;
        activeAll += 1;
      }
      byRoom.set(device.roomId, stat);
    }
    return { byRoom, activeAll };
  }, [devices]);

  const roomNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const room of layout.rooms) map.set(room.id, room.name);
    return map;
  }, [layout.rooms]);

  const focusedName = roomFilter
    ? roomEntries.find((entry) => entry.room.id === roomFilter)?.room.name ?? null
    : null;

  const groups = useMemo(() => {
    const list: Array<{ room: SmartHomeRoom; color: string; devices: SmartHomeDevice[] }> = [];
    for (const entry of roomEntries) {
      if (roomFilter !== null && entry.room.id !== roomFilter) continue;
      const roomDevices = devicesByRoom.get(entry.room.id) ?? [];
      if (roomDevices.length === 0 && roomFilter === null) continue;
      list.push({ room: entry.room, color: entry.color, devices: roomDevices });
    }
    return list;
  }, [roomEntries, devicesByRoom, roomFilter]);

  const visibleCount =
    roomFilter === null ? devices.length : devices.filter((device) => device.roomId === roomFilter).length;

  const renderRow = (device: SmartHomeDevice) => {
    const selected = device.id === selectedId;
    const active = deviceIsActive(device);
    return (
      <button
        key={device.id}
        type="button"
        data-testid={`smart-home-device-${device.id}`}
        aria-pressed={selected}
        onClick={() => onSelectDevice(device.id)}
        className={cn(
          "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]",
          selected
            ? "bg-[color-mix(in_srgb,var(--accent)_13%,transparent)] ring-1 ring-[var(--accent)]"
            : "hover:bg-[var(--surface-2)]",
        )}
      >
        <span
          className={cn(
            "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border",
            active
              ? "border-[color-mix(in_srgb,var(--accent)_35%,transparent)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--accent)]"
              : "border-[var(--hairline)] bg-[var(--surface-2)] text-[var(--text-3)]",
          )}
        >
          <DeviceTypeIcon type={device.type} size={14} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12px] font-medium text-[var(--text-1)]">{device.name}</span>
          <span className="block truncate text-[10.5px] leading-4 text-[var(--text-3)]">
            {roomNameById.get(device.roomId) ?? "未分配房间"}
          </span>
        </span>
        <span
          className={cn(
            "shrink-0 whitespace-nowrap text-right text-[10.5px] tabular-nums",
            active ? "font-medium text-[var(--text-1)]" : "text-[var(--text-3)]",
          )}
        >
          {deviceSummary(device)}
        </span>
      </button>
    );
  };

  const renderRoomButton = (
    roomId: string | null,
    name: string,
    color: string | null,
    stat: { total: number; active: number },
  ) => {
    const active = roomId === null ? roomFilter === null : roomFilter === roomId;
    return (
      <button
        key={roomId ?? "__all"}
        type="button"
        aria-pressed={active}
        title={`${name}：共 ${stat.total} 台设备，${stat.active} 台开启`}
        onClick={() => onSelectRoom(roomId)}
        className={cn(
          "flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-[var(--hairline)] px-2.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] lg:h-auto lg:w-full lg:rounded-lg lg:border-transparent lg:px-1.5 lg:py-1.5",
          active
            ? "bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--text-1)] ring-1 ring-[color-mix(in_srgb,var(--accent)_45%,transparent)]"
            : "text-[var(--text-2)] hover:bg-[var(--surface-2)]",
        )}
      >
        {color ? (
          <span
            className="h-2.5 w-2.5 shrink-0 rounded-full ring-1 ring-black/10"
            style={{ backgroundColor: color }}
            aria-hidden="true"
          />
        ) : (
          <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-md bg-[var(--surface-2)] text-[var(--text-3)]">
            <Layers size={11} />
          </span>
        )}
        <span className="min-w-0 truncate text-[12px] font-medium lg:flex-1">{name}</span>
        <span className="shrink-0 text-[10.5px] tabular-nums text-[var(--text-3)]">
          {stat.active}/{stat.total}
        </span>
      </button>
    );
  };

  return (
    <div className={cn("flex min-h-0 flex-col overflow-y-auto", className)} data-testid="smart-home-device-list">
      {/* 房间筛选：窄屏横向滚动 chips，lg 起恢复纵向列表 */}
      <div className="border-b border-[var(--hairline)] px-2.5 pb-2.5 pt-2.5 lg:pt-3">
        <div className="flex items-center justify-between px-1.5 pb-1.5">
          <span className="text-[11px] font-semibold tracking-wide text-[var(--text-3)]">房间</span>
          <span className="text-[10px] text-[var(--text-3)]">开 / 总</span>
        </div>
        <div className="flex gap-1.5 overflow-x-auto pb-0.5 lg:block lg:space-y-0.5 lg:overflow-visible lg:pb-0">
          {renderRoomButton(null, "全部房间", null, { total: devices.length, active: stats.activeAll })}
          {roomEntries.map(({ room, color }) =>
            renderRoomButton(room.id, room.name, color, stats.byRoom.get(room.id) ?? { total: 0, active: 0 }),
          )}
        </div>
      </div>

      {/* 设备列表 */}
      <div className="flex items-center justify-between px-3.5 pb-1.5 pt-3">
        <span className="truncate text-[11px] font-semibold tracking-wide text-[var(--text-3)]">
          设备{focusedName ? ` · ${focusedName}` : ""}
        </span>
        <span className="shrink-0 text-[10.5px] tabular-nums text-[var(--text-3)]">{visibleCount} 台</span>
      </div>

      {devices.length === 0 ? (
        <div className="px-3.5 py-6 text-center text-[11.5px] text-[var(--text-3)]">暂无设备</div>
      ) : (
        <div className="space-y-2 px-1.5 pb-3">
          {groups.map(({ room, devices: roomDevices }) => (
            <div key={room.id}>
              {roomFilter === null ? (
                <div className="px-2 pb-1 pt-1 text-[10.5px] font-medium text-[var(--text-3)]">{room.name}</div>
              ) : null}
              {roomDevices.length === 0 ? (
                <div className="px-2 py-2 text-[11.5px] text-[var(--text-3)]">该房间暂无设备</div>
              ) : (
                <div className="space-y-0.5">{roomDevices.map(renderRow)}</div>
              )}
            </div>
          ))}
          {roomFilter === null && orphanDevices.length > 0 ? (
            <div>
              <div className="px-2 pb-1 pt-1 text-[10.5px] font-medium text-[var(--text-3)]">未分配房间</div>
              <div className="space-y-0.5">{orphanDevices.map(renderRow)}</div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

/* ------------------------------ 控制面板 ------------------------------ */

export interface DeviceControlPanelProps {
  device: SmartHomeDevice | null;
  roomName: string;
  onChange: (patch: SmartHomeDevicePatch) => void;
  onClose: () => void;
  error?: string | null;
  className?: string;
}

const POWER_META: Record<SmartHomeDeviceType, { label: string; on: string; off: string }> = {
  light: { label: "灯光开关", on: "已点亮", off: "已关闭" },
  plug: { label: "插座电源", on: "已通电", off: "已断电" },
  ac: { label: "空调电源", on: "运行中", off: "已关机" },
  curtain: { label: "窗帘电机", on: "已启用", off: "已停用" },
};

export function DeviceControlPanel({
  device,
  roomName,
  onChange,
  onClose,
  error,
  className,
}: DeviceControlPanelProps) {
  if (!device) {
    return (
      <div
        className={cn("flex min-h-0 flex-col items-center justify-center gap-2 p-5 text-center", className)}
        data-testid="smart-home-control-empty"
      >
        <span className="flex h-10 w-10 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--text-3)]">
          <MousePointerClick size={17} />
        </span>
        <div className="text-[12.5px] font-semibold text-[var(--text-2)]">选择一个设备</div>
        <p className="max-w-[230px] text-[11.5px] leading-4 text-[var(--text-3)]">
          在 3D 场景或设备列表中点击设备，即可在这里控制开关、亮度、温度与窗帘开合。
        </p>
      </div>
    );
  }

  return (
    <div className={cn("flex min-h-0 flex-col", className)} data-testid="smart-home-control-panel">
      <div className="flex shrink-0 items-start gap-2.5 border-b border-[var(--hairline)] px-3.5 py-3">
        <span
          className={cn(
            "mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border",
            device.on
              ? "border-[color-mix(in_srgb,var(--accent)_35%,transparent)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--accent)]"
              : "border-[var(--hairline)] bg-[var(--surface-2)] text-[var(--text-3)]",
          )}
        >
          <DeviceTypeIcon type={device.type} size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold text-[var(--text-1)]">{device.name}</div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-3)]">
            <span className="truncate">{roomName}</span>
            <Badge tone="outline">{DEVICE_TYPE_LABEL[device.type]}</Badge>
          </div>
        </div>
        <Button
          variant="ghost"
          size="xs"
          icon={<X size={13} />}
          aria-label="关闭设备控制"
          title="关闭"
          className="-mr-1.5 -mt-1 px-1.5"
          onClick={onClose}
        />
      </div>

      <div key={device.id} className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3.5 py-3.5">
        {error ? (
          <div
            role="alert"
            className="rounded-lg bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-2.5 py-1.5 text-[11.5px] leading-4 text-[var(--danger)]"
          >
            {error}
          </div>
        ) : null}

        <PowerRow device={device} onChange={onChange} />

        {device.type === "light" ? <LightControls device={device} onChange={onChange} /> : null}
        {device.type === "ac" ? <AcControls device={device} onChange={onChange} /> : null}
        {device.type === "curtain" ? <CurtainControls device={device} onChange={onChange} /> : null}
        {device.type === "plug" ? (
          <p className="text-[11px] leading-4 text-[var(--text-3)]">插座仅支持通断电控制，状态会与 AI 操作实时同步。</p>
        ) : null}
      </div>
    </div>
  );
}

function PowerRow({
  device,
  onChange,
}: {
  device: SmartHomeDevice;
  onChange: (patch: SmartHomeDevicePatch) => void;
}) {
  const meta = POWER_META[device.type];
  return (
    <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5">
      <div className="min-w-0">
        <div className="text-[12px] font-medium text-[var(--text-1)]">{meta.label}</div>
        <div className="text-[11px] text-[var(--text-3)]">{device.on ? meta.on : meta.off}</div>
      </div>
      <Switch
        checked={device.on}
        onCheckedChange={(checked) => onChange({ on: checked })}
        aria-label={`${device.name} 电源开关`}
      />
    </div>
  );
}

function SliderControl({
  label,
  value,
  min,
  max,
  step,
  disabled = false,
  onChange,
  format,
  leftHint,
  rightHint,
  bar,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  disabled?: boolean;
  onChange: (value: number) => void;
  format: (value: number) => string;
  leftHint?: string;
  rightHint?: string;
  bar?: ReactNode;
}) {
  const [draft, setDraft] = useState<number | null>(null);
  const draftRef = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const flush = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const pending = draftRef.current;
    if (pending === null) return;
    draftRef.current = null;
    setDraft(null);
    if (pending !== valueRef.current) onChangeRef.current(pending);
  }, []);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      draftRef.current = null;
    },
    [],
  );

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (disabled) return;
    const next = Number(event.target.value);
    if (!Number.isFinite(next)) return;
    // 拖动期间只更新本地草稿，停止 160ms 或松手 / 失焦 / 按键抬起时提交一次
    draftRef.current = next;
    setDraft(next);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      flush();
    }, 160);
  };

  const shown = draft ?? value;

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11.5px] font-medium text-[var(--text-2)]">{label}</span>
        <span className="text-[11.5px] font-medium tabular-nums text-[var(--text-1)]">{format(shown)}</span>
      </div>
      {bar}
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={shown}
        disabled={disabled}
        aria-label={label}
        onChange={handleChange}
        onPointerUp={flush}
        onTouchEnd={flush}
        onKeyUp={flush}
        onBlur={flush}
        className="h-5 w-full cursor-pointer accent-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-45"
      />
      {leftHint || rightHint ? (
        <div className="flex items-center justify-between text-[10.5px] text-[var(--text-3)]">
          <span>{leftHint}</span>
          <span>{rightHint}</span>
        </div>
      ) : null}
    </div>
  );
}

function LightControls({
  device,
  onChange,
}: {
  device: SmartHomeLightDevice;
  onChange: (patch: SmartHomeDevicePatch) => void;
}) {
  const off = !device.on;
  return (
    <>
      <SliderControl
        label="亮度"
        value={device.brightness}
        min={BRIGHTNESS_MIN}
        max={BRIGHTNESS_MAX}
        step={1}
        disabled={off}
        onChange={(value) => onChange({ brightness: value })}
        format={(value) => `${Math.round(value)}%`}
        leftHint="0%"
        rightHint="100%"
      />
      <SliderControl
        label="色温"
        value={device.colorTempK}
        min={COLOR_TEMP_MIN}
        max={COLOR_TEMP_MAX}
        step={100}
        disabled={off}
        onChange={(value) => onChange({ colorTempK: value })}
        format={(value) => `${Math.round(value)}K · ${colorTempLabel(value)}`}
        leftHint="暖 2700K"
        rightHint="冷 6500K"
        bar={
          <div
            className="h-1.5 w-full rounded-full opacity-90"
            style={{
              background:
                "linear-gradient(90deg, rgb(255, 166, 87) 0%, rgb(255, 214, 170) 50%, rgb(206, 226, 255) 100%)",
            }}
            aria-hidden="true"
          />
        }
      />
      {off ? <p className="text-[11px] leading-4 text-[var(--text-3)]">开灯后可调节亮度与色温。</p> : null}
    </>
  );
}

function AcModeIcon({ mode }: { mode: SmartHomeAcMode }) {
  switch (mode) {
    case "cool":
      return <Snowflake size={12} />;
    case "heat":
      return <Flame size={12} />;
    case "fan":
      return <Fan size={12} />;
    case "auto":
      return <RefreshCw size={12} />;
  }
}

function AcControls({
  device,
  onChange,
}: {
  device: SmartHomeAcDevice;
  onChange: (patch: SmartHomeDevicePatch) => void;
}) {
  const off = !device.on;
  return (
    <>
      <SliderControl
        label="目标温度"
        value={device.targetTemp}
        min={AC_TEMP_MIN}
        max={AC_TEMP_MAX}
        step={1}
        disabled={off}
        onChange={(value) => onChange({ targetTemp: value })}
        format={(value) => `${Math.round(value)}℃`}
        leftHint="16℃"
        rightHint="30℃"
      />
      <div className="space-y-1.5">
        <div className="text-[11.5px] font-medium text-[var(--text-2)]">模式</div>
        <div className="grid grid-cols-4 gap-1.5" role="group" aria-label="空调模式">
          {AC_MODES.map((mode) => (
            <Button
              key={mode}
              variant={device.mode === mode ? "primary" : "secondary"}
              size="xs"
              disabled={off}
              aria-pressed={device.mode === mode}
              className="w-full px-1"
              icon={<AcModeIcon mode={mode} />}
              onClick={() => onChange({ mode })}
            >
              {AC_MODE_LABEL[mode]}
            </Button>
          ))}
        </div>
      </div>
      {off ? <p className="text-[11px] leading-4 text-[var(--text-3)]">开机后可调节目标温度与模式。</p> : null}
    </>
  );
}

function CurtainControls({
  device,
  onChange,
}: {
  device: SmartHomeCurtainDevice;
  onChange: (patch: SmartHomeDevicePatch) => void;
}) {
  return (
    <SliderControl
      label="开合度"
      value={device.position}
      min={CURTAIN_POSITION_MIN}
      max={CURTAIN_POSITION_MAX}
      step={1}
      onChange={(value) => onChange({ position: value })}
      format={(value) => `${Math.round(value)}%`}
      leftHint="全关 0%"
      rightHint="全开 100%"
    />
  );
}
