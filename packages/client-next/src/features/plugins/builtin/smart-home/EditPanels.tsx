import { useEffect, useMemo, useState, type ReactNode } from "react";
import type {
  SmartHomeAddDeviceInput,
  SmartHomeAddRoomInput,
  SmartHomeDevice,
  SmartHomeDeviceType,
  SmartHomeLayout,
  SmartHomeRoom,
  SmartHomeRoomPatch,
} from "@hl/contracts";
import { Save, Trash } from "lucide-react";
import { Button, FieldLabel, Input, Select, cn } from "../../../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../../../ui/overlays/index.ts";
import {
  DEVICE_TYPE_LABEL,
  ROOM_PALETTE,
  VERSION_CONFLICT_MESSAGE,
  defaultDeviceY,
  suggestRoomPlacement,
} from "./helpers.ts";

export interface EditActionResult {
  ok: boolean;
  message?: string;
}

export type AddRoomFormInput = Omit<SmartHomeAddRoomInput, "expectedRevision">;
export type AddDeviceFormInput = Omit<SmartHomeAddDeviceInput, "expectedRevision">;

const DEVICE_TYPE_OPTIONS: readonly SmartHomeDeviceType[] = ["light", "plug", "ac", "curtain"];

function formatCoord(value: number): string {
  if (!Number.isFinite(value)) return "";
  return String(Number(value.toFixed(2)));
}

function parseNumber(text: string): number | null {
  if (text.trim() === "") return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

function normalizeHex(color: string | undefined): string {
  if (typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color.trim())) return color.trim();
  return ROOM_PALETTE[0];
}

function notifyFailure(message: string): void {
  if (message === VERSION_CONFLICT_MESSAGE) return;
  toast.error(message);
}

function ErrorBanner({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div
      role="alert"
      data-testid="smart-home-edit-error"
      className="rounded-lg bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-2.5 py-1.5 text-[11.5px] leading-4 text-[var(--danger)]"
    >
      {message}
    </div>
  );
}

function Field({
  label,
  htmlFor,
  children,
  className,
}: {
  label: string;
  htmlFor?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("min-w-0", className)}>
      <FieldLabel htmlFor={htmlFor}>{label}</FieldLabel>
      {children}
    </div>
  );
}

function ColorSwatches({
  value,
  onChange,
  disabled = false,
}: {
  value: string;
  onChange: (color: string) => void;
  disabled?: boolean;
}) {
  const active = value.trim().toLowerCase();
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {ROOM_PALETTE.map((swatch, index) => {
        const selected = swatch.toLowerCase() === active;
        return (
          <button
            key={swatch}
            type="button"
            disabled={disabled}
            aria-label={`颜色 ${index + 1}`}
            aria-pressed={selected}
            title={swatch}
            onClick={() => onChange(swatch)}
            className={cn(
              "h-6 w-6 rounded-md border transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] disabled:cursor-not-allowed disabled:opacity-55",
              selected
                ? "border-[var(--accent)] ring-2 ring-[color-mix(in_srgb,var(--accent)_35%,transparent)]"
                : "border-[var(--hairline-strong)] hover:scale-105",
            )}
            style={{ backgroundColor: swatch }}
          />
        );
      })}
      <input
        type="color"
        aria-label="自定义颜色"
        disabled={disabled}
        value={normalizeHex(value)}
        onChange={(event) => onChange(event.target.value)}
        className="h-6 w-8 cursor-pointer rounded-md border border-[var(--hairline-strong)] bg-transparent p-0.5 disabled:cursor-not-allowed disabled:opacity-55"
      />
    </div>
  );
}

/* ------------------------------ 设备编辑面板 ------------------------------ */

export interface DeviceEditPanelProps {
  device: SmartHomeDevice;
  rooms: SmartHomeRoom[];
  busy: boolean;
  onRename: (name: string) => Promise<EditActionResult>;
  onChangeRoom: (roomId: string) => Promise<EditActionResult>;
  onMove: (x: number, z: number) => Promise<EditActionResult>;
  onDelete: () => Promise<EditActionResult>;
}

export function DeviceEditPanel({
  device,
  rooms,
  busy,
  onRename,
  onChangeRoom,
  onMove,
  onDelete,
}: DeviceEditPanelProps) {
  const [name, setName] = useState(device.name);
  const [xText, setXText] = useState(formatCoord(device.worldPosition[0]));
  const [zText, setZText] = useState(formatCoord(device.worldPosition[2]));
  const [error, setError] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const currentX = device.worldPosition[0];
  const currentZ = device.worldPosition[2];

  useEffect(() => {
    setName(device.name);
    setXText(formatCoord(device.worldPosition[0]));
    setZText(formatCoord(device.worldPosition[2]));
    setError(null);
  }, [device.id, device.name, device.worldPosition[0], device.worldPosition[2]]);

  const run = async (action: () => Promise<EditActionResult>, fallback: string): Promise<boolean> => {
    setError(null);
    const result = await action();
    if (!result.ok) {
      const message = result.message ?? fallback;
      setError(message);
      notifyFailure(message);
      return false;
    }
    return true;
  };

  const trimmedName = name.trim();
  const nameDirty = trimmedName !== device.name;
  const xParsed = parseNumber(xText);
  const zParsed = parseNumber(zText);
  const currentRoom = rooms.find((room) => room.id === device.roomId);
  const positionDirty =
    xParsed !== null &&
    zParsed !== null &&
    (Math.abs(xParsed - (Number.isFinite(currentX) ? currentX : NaN)) > 1e-6 ||
      Math.abs(zParsed - (Number.isFinite(currentZ) ? currentZ : NaN)) > 1e-6);

  const handleSaveName = async () => {
    if (trimmedName.length === 0) {
      setError("名称不能为空");
      return;
    }
    if (trimmedName.length > 20) {
      setError("名称需为 1–20 个字符");
      return;
    }
    if (!nameDirty) return;
    await run(() => onRename(trimmedName), "重命名失败");
  };

  const handleRoomChange = async (roomId: string) => {
    if (roomId === device.roomId) return;
    await run(() => onChangeRoom(roomId), "移动房间失败");
  };

  const handleApplyPosition = async () => {
    if (xParsed === null || zParsed === null) {
      setError("请输入有效的 X/Z 坐标");
      return;
    }
    if (currentRoom) {
      const minX = currentRoom.x;
      const maxX = currentRoom.x + currentRoom.width;
      const minZ = currentRoom.z;
      const maxZ = currentRoom.z + currentRoom.depth;
      if (xParsed < minX || xParsed > maxX || zParsed < minZ || zParsed > maxZ) {
        setError(
          `位置需位于房间「${currentRoom.name}」范围内（X ${formatCoord(minX)}–${formatCoord(maxX)}，Z ${formatCoord(minZ)}–${formatCoord(maxZ)}）`,
        );
        return;
      }
    }
    await run(() => onMove(xParsed, zParsed), "移动设备失败");
  };

  return (
    <div className="space-y-3 p-3.5" data-testid="smart-home-device-edit-panel">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] font-semibold text-[var(--text-1)]">编辑设备</span>
      </div>

      <ErrorBanner message={error} />

      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-1.5">
        <Field label="名称" htmlFor="device-edit-name">
          <Input
            id="device-edit-name"
            value={name}
            maxLength={20}
            disabled={busy}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void handleSaveName();
              }
            }}
          />
        </Field>
        <Button
          variant="secondary"
          size="sm"
          icon={<Save size={12} />}
          disabled={busy || !nameDirty || trimmedName.length === 0}
          onClick={() => void handleSaveName()}
        >
          保存
        </Button>
      </div>

      <Field label="所属房间" htmlFor="device-edit-room">
        <Select
          id="device-edit-room"
          value={device.roomId}
          disabled={busy || rooms.length === 0}
          onChange={(event) => void handleRoomChange(event.target.value)}
        >
          {rooms.length === 0 ? <option value={device.roomId}>暂无房间</option> : null}
          {rooms.map((room) => (
            <option key={room.id} value={room.id}>
              {room.name}
            </option>
          ))}
        </Select>
      </Field>

      <div className="grid grid-cols-2 gap-2">
        <Field label="X（米）" htmlFor="device-edit-x">
          <Input
            id="device-edit-x"
            type="number"
            step={0.1}
            value={xText}
            disabled={busy}
            onChange={(event) => setXText(event.target.value)}
          />
        </Field>
        <Field label="Z（米）" htmlFor="device-edit-z">
          <Input
            id="device-edit-z"
            type="number"
            step={0.1}
            value={zText}
            disabled={busy}
            onChange={(event) => setZText(event.target.value)}
          />
        </Field>
      </div>
      <Button
        variant="secondary"
        size="sm"
        className="w-full"
        disabled={busy || !positionDirty}
        onClick={() => void handleApplyPosition()}
      >
        应用
      </Button>

      <div className="border-t border-[var(--hairline)] pt-2.5">
        <Button
          variant="danger-ghost"
          size="xs"
          icon={<Trash size={12} />}
          disabled={busy}
          onClick={() => setDeleteOpen(true)}
        >
          删除设备
        </Button>
      </div>

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        destructive
        busy={busy}
        title={`删除设备「${device.name}」？此操作可撤销。`}
        confirmLabel="删除设备"
        onConfirm={async () => {
          await run(() => onDelete(), "删除设备失败");
          setDeleteOpen(false);
        }}
      />
    </div>
  );
}

/* ------------------------------ 房间编辑面板 ------------------------------ */

export interface RoomEditPanelProps {
  room: SmartHomeRoom;
  busy: boolean;
  onApply: (patch: SmartHomeRoomPatch) => Promise<EditActionResult>;
  onDelete: () => Promise<EditActionResult>;
}

export function RoomEditPanel({ room, busy, onApply, onDelete }: RoomEditPanelProps) {
  const [name, setName] = useState(room.name);
  const [color, setColor] = useState(room.color ?? ROOM_PALETTE[0]);
  const [xText, setXText] = useState(formatCoord(room.x));
  const [zText, setZText] = useState(formatCoord(room.z));
  const [widthText, setWidthText] = useState(formatCoord(room.width));
  const [depthText, setDepthText] = useState(formatCoord(room.depth));
  const [error, setError] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  useEffect(() => {
    setName(room.name);
    setColor(room.color ?? ROOM_PALETTE[0]);
    setXText(formatCoord(room.x));
    setZText(formatCoord(room.z));
    setWidthText(formatCoord(room.width));
    setDepthText(formatCoord(room.depth));
    setError(null);
  }, [room.id, room.name, room.color, room.x, room.z, room.width, room.depth]);

  const run = async (action: () => Promise<EditActionResult>, fallback: string): Promise<boolean> => {
    setError(null);
    const result = await action();
    if (!result.ok) {
      const message = result.message ?? fallback;
      setError(message);
      notifyFailure(message);
      return false;
    }
    return true;
  };

  const x = parseNumber(xText);
  const z = parseNumber(zText);
  const width = parseNumber(widthText);
  const depth = parseNumber(depthText);
  const trimmedName = name.trim();
  const dirty =
    trimmedName !== room.name ||
    color.toLowerCase() !== (room.color ?? "").toLowerCase() ||
    x !== room.x ||
    z !== room.z ||
    width !== room.width ||
    depth !== room.depth;

  const handleApply = async () => {
    if (trimmedName.length < 1 || trimmedName.length > 20) {
      setError("名称需为 1–20 个字符");
      return;
    }
    if (width === null || width < 1 || width > 20 || depth === null || depth < 1 || depth > 20) {
      setError("宽/深需在 1–20 米之间");
      return;
    }
    if (x === null || x < 0 || z === null || z < 0) {
      setError("X/Z 需为不小于 0 的数字");
      return;
    }
    if (!dirty) return;
    await run(
      () =>
        onApply({
          name: trimmedName,
          color,
          x,
          z,
          width,
          depth,
        }),
      "保存房间失败",
    );
  };

  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3.5" data-testid="smart-home-room-edit-panel">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] font-semibold text-[var(--text-1)]">编辑房间</span>
      </div>

      <ErrorBanner message={error} />

      <Field label="名称" htmlFor="room-edit-name">
        <Input
          id="room-edit-name"
          value={name}
          maxLength={20}
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>

      <Field label="颜色">
        <ColorSwatches value={color} onChange={setColor} disabled={busy} />
      </Field>

      <div className="grid grid-cols-2 gap-2">
        <Field label="X（米）" htmlFor="room-edit-x">
          <Input
            id="room-edit-x"
            type="number"
            step={0.1}
            value={xText}
            disabled={busy}
            onChange={(event) => setXText(event.target.value)}
          />
        </Field>
        <Field label="Z（米）" htmlFor="room-edit-z">
          <Input
            id="room-edit-z"
            type="number"
            step={0.1}
            value={zText}
            disabled={busy}
            onChange={(event) => setZText(event.target.value)}
          />
        </Field>
        <Field label="宽（米）" htmlFor="room-edit-width">
          <Input
            id="room-edit-width"
            type="number"
            step={0.1}
            value={widthText}
            disabled={busy}
            onChange={(event) => setWidthText(event.target.value)}
          />
        </Field>
        <Field label="深（米）" htmlFor="room-edit-depth">
          <Input
            id="room-edit-depth"
            type="number"
            step={0.1}
            value={depthText}
            disabled={busy}
            onChange={(event) => setDepthText(event.target.value)}
          />
        </Field>
      </div>

      <Button variant="primary" size="sm" className="w-full" disabled={busy || !dirty} onClick={() => void handleApply()}>
        应用
      </Button>

      <div className="border-t border-[var(--hairline)] pt-2.5">
        <Button
          variant="danger-ghost"
          size="xs"
          icon={<Trash size={12} />}
          disabled={busy}
          onClick={() => setDeleteOpen(true)}
        >
          删除房间
        </Button>
      </div>

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        destructive
        busy={busy}
        title={`删除房间「${room.name}」？此操作可撤销。`}
        confirmLabel="删除房间"
        onConfirm={async () => {
          await run(() => onDelete(), "删除房间失败");
          setDeleteOpen(false);
        }}
      />
    </div>
  );
}

/* ------------------------------ 添加房间弹窗 ------------------------------ */

export interface AddRoomModalProps {
  open: boolean;
  layout: SmartHomeLayout;
  rooms: SmartHomeRoom[];
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (input: AddRoomFormInput) => Promise<EditActionResult>;
}

export function AddRoomModal({ open, layout, rooms, busy, onOpenChange, onSubmit }: AddRoomModalProps) {
  const [name, setName] = useState("新房间");
  const [widthText, setWidthText] = useState("3");
  const [depthText, setDepthText] = useState("3");
  const [xText, setXText] = useState("0");
  const [zText, setZText] = useState("0");
  const [coordsTouched, setCoordsTouched] = useState(false);
  const [color, setColor] = useState<string>(ROOM_PALETTE[0]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    const spot = suggestRoomPlacement(layout, 3, 3);
    setName("新房间");
    setWidthText("3");
    setDepthText("3");
    setXText(formatCoord(spot.x));
    setZText(formatCoord(spot.z));
    setCoordsTouched(false);
    setColor(ROOM_PALETTE[rooms.length % ROOM_PALETTE.length]);
    setErrors({});
    setSubmitError(null);
    setSubmitting(false);
    // 仅在打开时重置；layout/rooms 变化不打断用户输入
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const updateSize = (nextWidth: string, nextDepth: string) => {
    setWidthText(nextWidth);
    setDepthText(nextDepth);
    if (coordsTouched) return;
    const w = parseNumber(nextWidth);
    const d = parseNumber(nextDepth);
    if (w === null || d === null || w <= 0 || d <= 0) return;
    const spot = suggestRoomPlacement(layout, w, d);
    setXText(formatCoord(spot.x));
    setZText(formatCoord(spot.z));
  };

  const parsedX = parseNumber(xText);
  const parsedZ = parseNumber(zText);
  const parsedWidth = parseNumber(widthText);
  const parsedDepth = parseNumber(depthText);
  const expands =
    parsedX !== null &&
    parsedZ !== null &&
    parsedWidth !== null &&
    parsedDepth !== null &&
    parsedWidth > 0 &&
    parsedDepth > 0 &&
    (parsedX + parsedWidth > layout.width + 1e-6 || parsedZ + parsedDepth > layout.depth + 1e-6);

  const resetErrorsFor = (key: string) => {
    setErrors((previous) => {
      if (!previous[key]) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
    setSubmitError(null);
  };

  const handleSubmit = async () => {
    const nextErrors: Record<string, string> = {};
    const trimmed = name.trim();
    if (trimmed.length < 1 || trimmed.length > 20) nextErrors.name = "名称需为 1–20 个字符";
    if (parsedWidth === null || parsedWidth < 1 || parsedWidth > 20) nextErrors.width = "宽度需在 1–20 米之间";
    if (parsedDepth === null || parsedDepth < 1 || parsedDepth > 20) nextErrors.depth = "深度需在 1–20 米之间";
    if (parsedX === null || parsedX < 0) nextErrors.x = "X 需为不小于 0 的数字";
    if (parsedZ === null || parsedZ < 0) nextErrors.z = "Z 需为不小于 0 的数字";
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;
    setSubmitting(true);
    setSubmitError(null);
    const result = await onSubmit({
      name: trimmed,
      x: parsedX as number,
      z: parsedZ as number,
      width: parsedWidth as number,
      depth: parsedDepth as number,
      color,
    });
    setSubmitting(false);
    if (result.ok) {
      toast.success("已添加房间");
      onOpenChange(false);
    } else {
      setSubmitError(result.message ?? "添加房间失败");
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="添加房间"
      description="设置房间名称、尺寸与位置；与现有房间重叠会被拒绝。"
      size="md"
      footer={
        <>
          <Button variant="ghost" disabled={busy || submitting} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button variant="primary" disabled={busy || submitting} onClick={() => void handleSubmit()}>
            添加房间
          </Button>
        </>
      }
    >
      <form
        data-testid="smart-home-add-room-modal"
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit();
        }}
      >
        {submitError ? (
          <ErrorBanner message={submitError} />
        ) : null}

        <Field label="名称" htmlFor="add-room-name">
          <Input
            id="add-room-name"
            value={name}
            maxLength={20}
            disabled={busy || submitting}
            onChange={(event) => {
              setName(event.target.value);
              resetErrorsFor("name");
            }}
          />
          {errors.name ? <p className="mt-1 text-[11px] text-[var(--danger)]">{errors.name}</p> : null}
        </Field>

        <div className="grid grid-cols-2 gap-2.5">
          <Field label="宽（米）" htmlFor="add-room-width">
            <Input
              id="add-room-width"
              type="number"
              step={0.1}
              min={1}
              max={20}
              value={widthText}
              disabled={busy || submitting}
              onChange={(event) => {
                updateSize(event.target.value, depthText);
                resetErrorsFor("width");
              }}
            />
            {errors.width ? <p className="mt-1 text-[11px] text-[var(--danger)]">{errors.width}</p> : null}
          </Field>
          <Field label="深（米）" htmlFor="add-room-depth">
            <Input
              id="add-room-depth"
              type="number"
              step={0.1}
              min={1}
              max={20}
              value={depthText}
              disabled={busy || submitting}
              onChange={(event) => {
                updateSize(widthText, event.target.value);
                resetErrorsFor("depth");
              }}
            />
            {errors.depth ? <p className="mt-1 text-[11px] text-[var(--danger)]">{errors.depth}</p> : null}
          </Field>
          <Field label="X（米）" htmlFor="add-room-x">
            <Input
              id="add-room-x"
              type="number"
              step={0.1}
              value={xText}
              disabled={busy || submitting}
              onChange={(event) => {
                setXText(event.target.value);
                setCoordsTouched(true);
                resetErrorsFor("x");
              }}
            />
            {errors.x ? <p className="mt-1 text-[11px] text-[var(--danger)]">{errors.x}</p> : null}
          </Field>
          <Field label="Z（米）" htmlFor="add-room-z">
            <Input
              id="add-room-z"
              type="number"
              step={0.1}
              value={zText}
              disabled={busy || submitting}
              onChange={(event) => {
                setZText(event.target.value);
                setCoordsTouched(true);
                resetErrorsFor("z");
              }}
            />
            {errors.z ? <p className="mt-1 text-[11px] text-[var(--danger)]">{errors.z}</p> : null}
          </Field>
        </div>

        {expands ? <p className="text-[11px] text-[var(--text-3)]">将扩展户型画布</p> : null}

        <Field label="颜色">
          <ColorSwatches value={color} onChange={setColor} disabled={busy || submitting} />
        </Field>
      </form>
    </Modal>
  );
}

/* ------------------------------ 添加设备弹窗 ------------------------------ */

export interface AddDeviceModalProps {
  open: boolean;
  rooms: SmartHomeRoom[];
  layout: SmartHomeLayout;
  defaultRoomId?: string | null;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (input: AddDeviceFormInput) => Promise<EditActionResult>;
}

export function AddDeviceModal({
  open,
  rooms,
  layout,
  defaultRoomId,
  busy,
  onOpenChange,
  onSubmit,
}: AddDeviceModalProps) {
  const [roomId, setRoomId] = useState("");
  const [type, setType] = useState<SmartHomeDeviceType>("light");
  const [name, setName] = useState("");
  const [xText, setXText] = useState("");
  const [zText, setZText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    const preferred = defaultRoomId && rooms.some((room) => room.id === defaultRoomId) ? defaultRoomId : rooms[0]?.id ?? "";
    setRoomId(preferred);
    setType("light");
    setName("");
    setXText("");
    setZText("");
    setError(null);
    setFieldErrors({});
    setSubmitting(false);
    // 仅在打开时重置；rooms 变化由下方 effect 兜底
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const selectedRoom = useMemo(() => rooms.find((room) => room.id === roomId) ?? null, [rooms, roomId]);

  // 打开期间房间列表被外部更新（例如被删除）时回退到第一个房间；初始值由 open effect 负责
  useEffect(() => {
    if (!open || roomId === "") return;
    if (rooms.some((room) => room.id === roomId)) return;
    setRoomId(rooms[0]?.id ?? "");
  }, [open, rooms, roomId]);

  const handleSubmit = async () => {
    const nextErrors: Record<string, string> = {};
    if (!selectedRoom) {
      setError("暂无可选房间，请先添加房间");
      return;
    }
    const trimmedName = name.trim();
    if (trimmedName.length > 20) nextErrors.name = "名称不能超过 20 个字符";
    const xValue = parseNumber(xText);
    const zValue = parseNumber(zText);
    const xFilled = xText.trim() !== "";
    const zFilled = zText.trim() !== "";
    if (xFilled && xValue === null) nextErrors.x = "请输入有效的 X 坐标";
    if (zFilled && zValue === null) nextErrors.z = "请输入有效的 Z 坐标";
    if (xFilled !== zFilled) {
      nextErrors.position = "X 和 Z 需同时填写";
    } else if (xFilled && zFilled && xValue !== null && zValue !== null) {
      if (
        xValue < selectedRoom.x ||
        xValue > selectedRoom.x + selectedRoom.width ||
        zValue < selectedRoom.z ||
        zValue > selectedRoom.z + selectedRoom.depth
      ) {
        nextErrors.position = "设备位置需位于所选房间范围内";
      }
    }
    setFieldErrors(nextErrors);
    setError(null);
    if (Object.keys(nextErrors).length > 0) return;
    const input: AddDeviceFormInput = { roomId: selectedRoom.id, type };
    if (trimmedName) input.name = trimmedName;
    if (xFilled && zFilled && xValue !== null && zValue !== null) {
      input.worldPosition = [xValue, defaultDeviceY(type, layout.wallHeight), zValue];
    }
    setSubmitting(true);
    const result = await onSubmit(input);
    setSubmitting(false);
    if (result.ok) {
      toast.success("已添加设备");
      onOpenChange(false);
    } else {
      setError(result.message ?? "添加设备失败");
    }
  };

  const noRooms = rooms.length === 0;

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="添加设备"
      description="选择所属房间与类型；可选填名称和房间内的精确位置。"
      size="md"
      footer={
        <>
          <Button variant="ghost" disabled={busy || submitting} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button variant="primary" disabled={busy || submitting || noRooms} onClick={() => void handleSubmit()}>
            添加设备
          </Button>
        </>
      }
    >
      <form
        data-testid="smart-home-add-device-modal"
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit();
        }}
      >
        {error ? <ErrorBanner message={error} /> : null}
        {noRooms ? (
          <div className="rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)] px-2.5 py-2 text-[11.5px] leading-4 text-[var(--text-3)]">
            暂无房间，请先点击「添加房间」创建房间后再添加设备。
          </div>
        ) : null}

        <div className="grid grid-cols-2 gap-2.5">
          <Field label="所属房间" htmlFor="add-device-room">
            <Select
              id="add-device-room"
              value={roomId}
              disabled={busy || submitting || noRooms}
              onChange={(event) => {
                setRoomId(event.target.value);
                setFieldErrors((previous) => {
                  const next = { ...previous };
                  delete next.position;
                  return next;
                });
              }}
            >
              {noRooms ? <option value="">暂无房间</option> : null}
              {rooms.map((room) => (
                <option key={room.id} value={room.id}>
                  {room.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="类型" htmlFor="add-device-type">
            <Select
              id="add-device-type"
              value={type}
              disabled={busy || submitting}
              onChange={(event) => setType(event.target.value as SmartHomeDeviceType)}
            >
              {DEVICE_TYPE_OPTIONS.map((option) => (
                <option key={option} value={option}>
                  {DEVICE_TYPE_LABEL[option]}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <Field label="名称（可选）" htmlFor="add-device-name">
          <Input
            id="add-device-name"
            value={name}
            maxLength={20}
            placeholder="自动命名"
            disabled={busy || submitting}
            onChange={(event) => setName(event.target.value)}
          />
          {fieldErrors.name ? <p className="mt-1 text-[11px] text-[var(--danger)]">{fieldErrors.name}</p> : null}
        </Field>

        <div className="grid grid-cols-2 gap-2.5">
          <Field label="X（可选）" htmlFor="add-device-x">
            <Input
              id="add-device-x"
              type="number"
              step={0.1}
              value={xText}
              placeholder="房间中心"
              disabled={busy || submitting || noRooms}
              onChange={(event) => {
                setXText(event.target.value);
                setFieldErrors((previous) => {
                  const next = { ...previous };
                  delete next.position;
                  delete next.x;
                  return next;
                });
              }}
            />
            {fieldErrors.x ? <p className="mt-1 text-[11px] text-[var(--danger)]">{fieldErrors.x}</p> : null}
          </Field>
          <Field label="Z（可选）" htmlFor="add-device-z">
            <Input
              id="add-device-z"
              type="number"
              step={0.1}
              value={zText}
              placeholder="房间中心"
              disabled={busy || submitting || noRooms}
              onChange={(event) => {
                setZText(event.target.value);
                setFieldErrors((previous) => {
                  const next = { ...previous };
                  delete next.position;
                  delete next.z;
                  return next;
                });
              }}
            />
            {fieldErrors.z ? <p className="mt-1 text-[11px] text-[var(--danger)]">{fieldErrors.z}</p> : null}
          </Field>
        </div>
        {fieldErrors.position ? <p className="text-[11px] text-[var(--danger)]">{fieldErrors.position}</p> : null}
        {selectedRoom ? (
          <p className="text-[11px] leading-4 text-[var(--text-3)]">
            房间范围：X {formatCoord(selectedRoom.x)}–{formatCoord(selectedRoom.x + selectedRoom.width)} m，Z{" "}
            {formatCoord(selectedRoom.z)}–{formatCoord(selectedRoom.z + selectedRoom.depth)} m；留空则放在房间中心。
          </p>
        ) : null}
      </form>
    </Modal>
  );
}

/* ------------------------------ 恢复默认确认 ------------------------------ */

export function RestoreDefaultConfirm({
  open,
  busy,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<EditActionResult>;
}) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      destructive
      busy={busy}
      title="恢复默认户型"
      description="将重置所有房间、设备与设备状态，并清空撤销/重做历史。"
      confirmLabel="恢复默认"
      onConfirm={async () => {
        await onConfirm();
        onOpenChange(false);
      }}
    />
  );
}
