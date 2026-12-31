import type { SmartHomeDeviceType } from "@hl/contracts";
import {
  Compass,
  FolderPlus,
  Pencil,
  Plus,
  Redo2,
  RefreshCw,
  RotateCcw,
  Undo2,
  X,
} from "lucide-react";
import { Button, cn } from "../../../../ui/kit/index.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../../../ui/overlays/index.ts";
import { DeviceTypeIcon } from "./DeviceControls.tsx";
import { DEVICE_TYPE_LABEL } from "./helpers.ts";

const PLACE_DEVICE_TYPES: readonly SmartHomeDeviceType[] = ["light", "plug", "ac", "curtain"];

function placeLabel(type: SmartHomeDeviceType): string {
  return type === "light" ? "灯" : DEVICE_TYPE_LABEL[type];
}

const TOOLBAR_BTN_CLASS =
  "bg-[color-mix(in_srgb,var(--surface-1)_88%,transparent)] backdrop-blur-sm";

export interface EditToolbarProps {
  editMode: boolean;
  onEditModeChange: (editMode: boolean) => void;
  busy: boolean;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel?: string;
  redoLabel?: string;
  onUndo: () => void;
  onRedo: () => void;
  onAddRoom: () => void;
  /** 进入放置模式（3D 场景点击地面放置） */
  onPickDevice: (type: SmartHomeDeviceType) => void;
  /** 打开表单添加设备弹窗 */
  onOpenAddDeviceForm: () => void;
  onRestoreDefault: () => void;
  hasRooms: boolean;
  placementType?: SmartHomeDeviceType | null;
  /** 是否支持 3D 放置（fallback 下直接打开表单） */
  placementEnabled?: boolean;
  onResetView?: () => void;
  onTopView?: () => void;
  buttonClassName?: string;
}

export function EditToolbar({
  editMode,
  onEditModeChange,
  busy,
  canUndo,
  canRedo,
  undoLabel,
  redoLabel,
  onUndo,
  onRedo,
  onAddRoom,
  onPickDevice,
  onOpenAddDeviceForm,
  onRestoreDefault,
  hasRooms,
  placementType = null,
  placementEnabled = true,
  onResetView,
  onTopView,
  buttonClassName,
}: EditToolbarProps) {
  const btnClass = buttonClassName ?? TOOLBAR_BTN_CLASS;
  const undoTitle = undoLabel ? `撤销：${undoLabel}` : "撤销";
  const redoTitle = redoLabel ? `重做：${redoLabel}` : "重做";
  const addDeviceDisabled = !hasRooms;

  return (
    <div
      className="flex flex-wrap items-center justify-end gap-1.5"
      data-testid="smart-home-toolbar"
    >
      <div
        role="group"
        aria-label="查看模式"
        className="flex items-center rounded-lg border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--surface-1)_88%,transparent)] p-0.5 shadow-sm backdrop-blur-sm"
      >
        <button
          type="button"
          aria-pressed={!editMode}
          onClick={() => onEditModeChange(false)}
          className={cn(
            "h-7 rounded-md px-2.5 text-[12px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]",
            !editMode
              ? "bg-[var(--surface-1)] text-[var(--text-1)] shadow-sm"
              : "text-[var(--text-2)] hover:text-[var(--text-1)]",
          )}
        >
          浏览
        </button>
        <button
          type="button"
          aria-pressed={editMode}
          onClick={() => onEditModeChange(true)}
          className={cn(
            "h-7 rounded-md px-2.5 text-[12px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]",
            editMode
              ? "bg-[var(--surface-1)] text-[var(--text-1)] shadow-sm"
              : "text-[var(--text-2)] hover:text-[var(--text-1)]",
          )}
        >
          编辑
        </button>
      </div>

      {editMode ? (
        <>
          {!placementEnabled ? (
            <Button
              variant="secondary"
              size="sm"
              icon={<Plus size={12} />}
              className={btnClass}
              disabled={addDeviceDisabled}
              title={addDeviceDisabled ? "请先添加房间" : "添加设备"}
              onClick={onOpenAddDeviceForm}
            >
              添加设备
            </Button>
          ) : addDeviceDisabled ? (
            <Button
              variant="secondary"
              size="sm"
              icon={<Plus size={12} />}
              className={btnClass}
              disabled
              title="请先添加房间"
            >
              添加设备
            </Button>
          ) : (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Plus size={12} />}
                  className={btnClass}
                >
                  添加设备
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {PLACE_DEVICE_TYPES.map((type) => (
                  <DropdownMenuItem key={type} onSelect={() => onPickDevice(type)}>
                    <DeviceTypeIcon type={type} size={13} />
                    <span>{placeLabel(type)}</span>
                    {placementType === type ? (
                      <span className="ml-auto text-[10px] text-[var(--accent)]">放置中</span>
                    ) : null}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={onOpenAddDeviceForm}>
                  <Pencil size={13} />
                  <span>表单添加…</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          <Button
            variant="secondary"
            size="sm"
            icon={<FolderPlus size={12} />}
            className={btnClass}
            onClick={onAddRoom}
          >
            添加房间
          </Button>

          <Button
            variant="secondary"
            size="sm"
            icon={<Undo2 size={12} />}
            className={btnClass}
            disabled={!canUndo || busy}
            title={undoTitle}
            aria-label={undoTitle}
            onClick={onUndo}
          >
            撤销
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon={<Redo2 size={12} />}
            className={btnClass}
            disabled={!canRedo || busy}
            title={redoTitle}
            aria-label={redoTitle}
            onClick={onRedo}
          >
            重做
          </Button>

          <Button
            variant="secondary"
            size="sm"
            icon={<RefreshCw size={12} />}
            className={btnClass}
            disabled={busy}
            title="恢复默认户型"
            onClick={onRestoreDefault}
          >
            恢复默认
          </Button>
        </>
      ) : null}

      {onResetView && onTopView ? (
        <>
          <Button
            variant="secondary"
            size="sm"
            icon={<RotateCcw size={12} />}
            className={btnClass}
            title="重置相机到总览视角（也可双击场景）"
            onClick={onResetView}
          >
            重置视角
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon={<Compass size={12} />}
            className={btnClass}
            title="俯视整个户型"
            onClick={onTopView}
          >
            俯视
          </Button>
        </>
      ) : null}
    </div>
  );
}

export function EditHintBar({ editMode, className }: { editMode: boolean; className?: string }) {
  const text = editMode
    ? "拖设备移动 · 拖房间手柄移动 · 点击地面选中房间 · 右键平移 · Esc 取消"
    : "左键旋转 · 右键平移 · 滚轮缩放 · 点击设备控制 · 双击重置视角";
  return (
    <div
      data-testid="smart-home-hint-bar"
      className={cn(
        "pointer-events-none hidden items-center rounded-full border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--surface-1)_82%,transparent)] px-2.5 py-1 text-[10.5px] text-[var(--text-3)] shadow-sm backdrop-blur-sm sm:flex",
        className,
      )}
    >
      {text}
    </div>
  );
}

export function PlacementBanner({
  type,
  onCancel,
}: {
  type: SmartHomeDeviceType;
  onCancel?: () => void;
}) {
  return (
    <div
      className="pointer-events-none absolute left-1/2 top-16 z-30 -translate-x-1/2 px-3"
      data-testid="smart-home-placement-banner"
    >
      <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-[color-mix(in_srgb,var(--accent)_45%,transparent)] bg-[color-mix(in_srgb,var(--surface-1)_92%,transparent)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-1)] shadow-sm backdrop-blur-sm">
        <span className="whitespace-nowrap">点击房间地面放置「{DEVICE_TYPE_LABEL[type]}」· Esc 取消</span>
        {onCancel ? (
          <button
            type="button"
            aria-label="取消放置"
            title="取消放置"
            onClick={onCancel}
            className="flex h-5 w-5 items-center justify-center rounded-full text-[var(--text-3)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
          >
            <X size={12} />
          </button>
        ) : null}
      </div>
    </div>
  );
}
