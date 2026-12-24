import { useEffect, useRef, type RefObject } from "react";
import { ResizeHandles, useDialogDrag, useDialogResize } from "./dialog-resize.tsx";
import { SettingsIcon } from "./icons.tsx";

/** 多个弹窗叠加时只让最上层响应 Escape 与焦点陷阱 */
const dialogStack: symbol[] = [];

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * 登记一层弹窗。只有栈顶处理 Escape / Tab。
 * `captureEscape` 用于盖在设置壳上的内层（模型编辑）：捕获阶段先 preventDefault，
 * 设置壳和页面级监听都不会把整窗关掉。
 */
export function useDialogLayer(
  active: boolean,
  onClose: () => void,
  panelRef: RefObject<HTMLElement | null>,
  captureEscape = false,
): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!active) return;
    const id = Symbol("dialog");
    dialogStack.push(id);
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus();
    const onKey = (event: KeyboardEvent): void => {
      if (dialogStack[dialogStack.length - 1] !== id) return;
      if (event.key === "Escape") {
        // 内层详情先在捕获阶段 preventDefault；被拦住的 Escape 不再关这一层
        if (event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const focusables = panelRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE);
      if (!focusables || focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const current = document.activeElement;
      if (!event.shiftKey && current === last) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && (current === first || current === panelRef.current)) {
        event.preventDefault();
        last.focus();
      }
    };
    window.addEventListener("keydown", onKey, captureEscape);
    return () => {
      window.removeEventListener("keydown", onKey, captureEscape);
      const index = dialogStack.indexOf(id);
      if (index >= 0) dialogStack.splice(index, 1);
      previous?.focus();
    };
  }, [active, captureEscape, panelRef]);
}

export function DialogShell({
  title,
  subtitle,
  onClose,
  children,
  tabs,
  activeTab,
  onTab,
  footer,
  wide = false,
  fill = false,
  resizeKey,
  presentation = "dialog",
}: {
  title: string;
  subtitle: string;
  onClose: () => void;
  children: React.ReactNode;
  tabs?: Array<{ key: string; label: string }>;
  activeTab?: string;
  onTab?: (key: string) => void;
  /** 固定在滚动区下方的操作栏（保存 / 取消等），避免长表单要滚到底才能提交 */
  footer?: React.ReactNode;
  wide?: boolean;
  /** 子节点自己铺满并滚动，用于带侧栏的设置窗口 */
  fill?: boolean;
  /** 缩放尺寸的持久化 key；默认按标题区分 */
  resizeKey?: string;
  /** dialog = 浮层（兼容旧入口）；page = 整页路由（Hermes 重构后的默认形态） */
  presentation?: "dialog" | "page";
}) {
  const isPage = presentation === "page";
  const panelRef = useRef<HTMLDivElement | null>(null);
  useDialogLayer(!isPage, onClose, panelRef);
  const resize = useDialogResize({
    storageKey: "hl.dialog.size." + (resizeKey ?? title),
    defaultWidth: fill ? 1024 : wide ? 768 : 672,
    defaultHeight: fill ? Math.min(820, typeof window === "undefined" ? 820 : Math.floor(window.innerHeight * 0.9)) : undefined,
    minWidth: fill ? 720 : 400,
    minHeight: fill ? 480 : 260,
  });
  const drag = useDialogDrag({ storageKey: "hl.dialog.pos." + (resizeKey ?? title) });

  // 标题栏一带可拖动；按钮、Tab 和输入框保持原交互
  const isDragHandle = (event: React.MouseEvent<HTMLDivElement>): boolean => {
    if (event.clientY - event.currentTarget.getBoundingClientRect().top > 100) return false;
    return !(event.target as HTMLElement).closest("button, input, textarea, a, select, [role=button]");
  };
  const resizeStyle = resize.getStyle();
  const transform = [resizeStyle.transform, drag.style.transform].filter(Boolean).join(" ");

  const panel = (
    <div
      ref={panelRef}
      tabIndex={-1}
      role={isPage ? "region" : "dialog"}
      aria-modal={isPage ? undefined : "true"}
      aria-label={title}
      data-presentation={presentation}
      className={
        isPage
          ? "relative flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-[var(--canvas)]"
          : "sheet desktop-no-drag relative flex flex-col overflow-hidden " +
            (fill ? "max-h-[98dvh] max-w-[min(96vw,1400px)]" : "max-h-[98dvh] max-w-[96vw]")
      }
      style={isPage ? undefined : { ...resizeStyle, ...drag.style, ...(transform ? { transform } : {}) }}
      onPointerDown={
        isPage
          ? undefined
          : (event) => {
              // 窄屏禁用标题栏拖拽：触摸拖动会吞掉滚动手势，且没有桌面那样的大屏空间。
              if (window.innerWidth > 640 && isDragHandle(event)) drag.startDrag(event);
            }
      }
      onDoubleClick={
        isPage
          ? undefined
          : (event) => {
              if (isDragHandle(event)) {
                event.stopPropagation();
                drag.reset();
              }
            }
      }
    >
      {/* 固定头部：标题 + Tab + 关闭 */}
      <div
        className={
          (isPage ? "desktop-drag " : "") +
          "shrink-0 border-b border-[var(--hairline)] bg-[var(--surface-1)] px-5 pb-3 " +
          (isPage ? "pt-3" : "pt-4")
        }
      >
        <div className={isPage ? "mx-auto flex w-full max-w-5xl items-start gap-3" : "flex items-start gap-3"}>
          <span className="flex h-9 w-9 items-center justify-center rounded-[var(--radius-md)] bg-[var(--surface-2)] text-[var(--text-2)]">
            <SettingsIcon size={17} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-[18px] font-semibold tracking-tight text-[var(--text-1)]">{title}</h2>
            <p className="mt-0.5 text-[12.5px] text-[var(--text-3)]">{subtitle}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="dialog-close-icon desktop-no-drag"
            title={isPage ? "返回" : "关闭"}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
        {tabs && tabs.length > 0 ? (
          <div
            className={"segmented mt-3 " + (isPage ? "mx-auto w-full max-w-5xl" : "")}
            role="tablist"
            aria-label={title}
          >
            {tabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.key}
                onClick={() => onTab?.(tab.key)}
                className={
                  "segmented-item shrink-0 whitespace-nowrap px-3 py-1.5 text-[12px] font-medium transition " +
                  (activeTab === tab.key ? "segmented-item-active" : "")
                }
              >
                {tab.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      {/* 内容区独立滚动 */}
      <div
        className={
          fill
            ? "flex min-h-0 flex-1 flex-col overflow-hidden"
            : "thin-scroll min-h-0 flex-1 overflow-y-auto p-4 sm:p-5"
        }
      >
        {children}
      </div>
      {footer ? (
        <div className="shrink-0 border-t border-[var(--hairline)] bg-[var(--surface-1)] px-4 py-3 sm:px-5">
          {footer}
        </div>
      ) : null}
      {isPage ? null : <ResizeHandles startResize={resize.startResize} reset={resize.reset} />}
    </div>
  );

  if (isPage) return panel;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center px-4">
      <button
        type="button"
        aria-label="关闭设置"
        onClick={onClose}
        className="absolute inset-0 bg-black/30 backdrop-blur-sm"
      />
      {panel}
    </div>
  );
}


export function Toggle({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={
        "relative h-7 w-12 shrink-0 rounded-full transition " +
        (checked ? "bg-zinc-900" : "bg-black/[0.18]") +
        (disabled ? " opacity-40" : "")
      }
    >
      <span
        className="absolute top-1 h-5 w-5 rounded-full bg-white shadow-sm"
      />
    </button>
  );
}

