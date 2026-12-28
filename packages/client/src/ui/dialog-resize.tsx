import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";

/**
 * 弹窗拖拽缩放：右边缘、下边缘、右下角。
 *
 * 弹窗用 flex 居中，直接改 width/height 会让两边同时扩张、边缘跟不上鼠标。
 * 因此拖拽时同步用 transform 补偿半个增量，让被拖的那条边始终贴着指针。
 * 尺寸与补偿都持久化，下次打开保持上次大小。
 */

export type ResizeSize = {
  width: number | null;
  height: number | null;
  offsetX: number;
  offsetY: number;
};

export type ResizeEdge = "right" | "bottom" | "bottom-right";

const EMPTY: ResizeSize = { width: null, height: null, offsetX: 0, offsetY: 0 };

function readSize(key: string | undefined): ResizeSize {
  if (!key) return { ...EMPTY };
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return { ...EMPTY };
    const value = JSON.parse(raw) as Partial<ResizeSize>;
    return {
      width: typeof value.width === "number" && value.width > 0 ? value.width : null,
      height: typeof value.height === "number" && value.height > 0 ? value.height : null,
      offsetX: typeof value.offsetX === "number" ? value.offsetX : 0,
      offsetY: typeof value.offsetY === "number" ? value.offsetY : 0,
    };
  } catch {
    return { ...EMPTY };
  }
}

function persist(key: string | undefined, size: ResizeSize): void {
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(size));
  } catch {
    // 隐私模式：不持久化，仍可在本次会话内缩放
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export type DialogDragOffset = { x: number; y: number };

function readOffset(key: string): DialogDragOffset {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return { x: 0, y: 0 };
    const value = JSON.parse(raw) as Partial<DialogDragOffset>;
    const x = typeof value.x === "number" && Number.isFinite(value.x) ? value.x : 0;
    const y = typeof value.y === "number" && Number.isFinite(value.y) ? value.y : 0;
    // 手机视口不适合沿用桌面拖拽出的位移；其余按当前视口重新钳制，避免弹窗被移出屏幕。
    if (
      window.innerWidth <= 640 ||
      (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches)
    ) {
      return { x: 0, y: 0 };
    }
    const limitX = Math.max(0, window.innerWidth / 2 - 80);
    const limitY = Math.max(0, window.innerHeight / 2 - 80);
    return { x: clamp(x, -limitX, limitX), y: clamp(y, -limitY, limitY) };
  } catch {
    return { x: 0, y: 0 };
  }
}

/**
 * 居中弹窗的位置拖拽：把返回的 startDrag 绑到标题栏，style 传给 ResizablePanel。
 * 位移是独立的 transform，和缩放的居中补偿叠加，互不覆盖；双击把手恢复居中。
 */
export function useDialogDrag(options: { storageKey: string }): {
  offset: DialogDragOffset;
  style: CSSProperties;
  startDrag: (event: ReactPointerEvent<HTMLElement>) => void;
  reset: () => void;
} {
  const { storageKey } = options;
  const [offset, setOffset] = useState<DialogDragOffset>(() => readOffset(storageKey));
  const offsetRef = useRef(offset);
  offsetRef.current = offset;
  // 拖拽途中弹窗被关掉时也要收掉 window 监听器和 body 上的抓取光标
  const cleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanupRef.current?.(), []);

  const startDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      // 标题栏里的按钮、输入框保持原交互，不把它们当成拖拽把手
      if (
        (event.target as HTMLElement).closest(
          "button, input, textarea, a, select, [role=button]",
        )
      )
        return;
      // 嵌套弹窗时只拖最内层，避免冒泡把外层弹窗一起带走
      event.preventDefault();
      event.stopPropagation();

      const startX = event.clientX;
      const startY = event.clientY;
      const start = { ...offsetRef.current };
      let next = start;
      document.body.style.userSelect = "none";
      document.body.style.cursor = "grabbing";

      function onMove(move: PointerEvent): void {
        // 留一点余量，避免把整个弹窗拖出屏幕后找不回来
        const limitX = Math.max(0, window.innerWidth / 2 - 80);
        const limitY = Math.max(0, window.innerHeight / 2 - 80);
        next = {
          x: clamp(start.x + move.clientX - startX, -limitX, limitX),
          y: clamp(start.y + move.clientY - startY, -limitY, limitY),
        };
        offsetRef.current = next;
        setOffset(next);
      }
      function finish(persist: boolean): void {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        cleanupRef.current = null;
        if (persist) {
          try {
            localStorage.setItem(storageKey, JSON.stringify(next));
          } catch {
            // 隐私模式：本次会话内仍可拖动
          }
        }
      }
      function onUp(): void {
        finish(true);
      }

      cleanupRef.current = () => finish(false);
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [storageKey],
  );

  const reset = useCallback(() => {
    const next = { x: 0, y: 0 };
    offsetRef.current = next;
    setOffset(next);
    try {
      localStorage.removeItem(storageKey);
    } catch {
      // ignore
    }
  }, [storageKey]);

  return {
    offset,
    style: { transform: `translate(${offset.x}px, ${offset.y}px)` },
    startDrag,
    reset,
  };
}

/** 右侧滑出 sheet 的宽度拖拽：拖左边缘，宽度越大左边界越往左。 */
export function useSheetResize(options: {
  storageKey: string;
  defaultWidth: number;
  minWidth?: number;
  maxWidth?: number;
}): {
  width: number;
  startResize: (event: ReactPointerEvent<HTMLElement>) => void;
  reset: () => void;
  handle: React.ReactNode;
} {
  const { storageKey, defaultWidth, minWidth = 360, maxWidth = 900 } = options;
  const [width, setState] = useState<number>(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      const value = raw ? Number(raw) : NaN;
      return Number.isFinite(value) && value >= minWidth ? Math.min(value, maxWidth) : defaultWidth;
    } catch {
      return defaultWidth;
    }
  });
  const widthRef = useRef(width);
  widthRef.current = width;

  const startResize = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const startX = event.clientX;
      const startWidth = widthRef.current;
      const cap = Math.min(maxWidth, window.innerWidth - 48);
      let next = startWidth;
      document.body.style.userSelect = "none";
      document.body.style.cursor = "ew-resize";
      const onMove = (move: PointerEvent): void => {
        // 左侧拖拽：向右移动 => 变窄
        next = clamp(startWidth - (move.clientX - startX), minWidth, cap);
        widthRef.current = next;
        setState(next);
      };
      const onUp = (): void => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        try {
          localStorage.setItem(storageKey, String(next));
        } catch {
          // ignore
        }
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [maxWidth, minWidth, storageKey],
  );

  const reset = useCallback(() => {
    widthRef.current = defaultWidth;
    setState(defaultWidth);
    try {
      localStorage.removeItem(storageKey);
    } catch {
      // ignore
    }
  }, [defaultWidth, storageKey]);

  const handle = (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="拖动调整面板宽度"
      title="拖动调整宽度，双击恢复默认"
      onPointerDown={startResize}
      onDoubleClick={reset}
      className="dialog-sheet-resize-handle"
    />
  );

  return { width, startResize, reset, handle };
}

export function useDialogResize(options: {
  /** localStorage key；不传则不持久化 */
  storageKey?: string;
  /** 未拖拽时的宽度（Tailwind max-w 的像素值） */
  defaultWidth: number;
  /** 未拖拽时的高度；不传则由内容决定 */
  defaultHeight?: number;
  minWidth?: number;
  minHeight?: number;
  /** 居中弹窗需要 transform 补偿；右下锚定的 popover 不需要 */
  anchor?: "center" | "bottom-right";
}): {
  size: ResizeSize;
  startResize: (edge: ResizeEdge, event: ReactPointerEvent<HTMLElement>) => void;
  reset: () => void;
  getStyle: () => CSSProperties;
} {
  const {
    storageKey,
    defaultWidth,
    defaultHeight,
    minWidth = 360,
    minHeight = 240,
    anchor = "center",
  } = options;
  const [size, setSizeState] = useState<ResizeSize>(() => readSize(storageKey));
  const sizeRef = useRef(size);
  sizeRef.current = size;

  const setSize = useCallback(
    (next: ResizeSize) => {
      sizeRef.current = next;
      setSizeState(next);
    },
    [],
  );

  const startResize = useCallback(
    (edge: ResizeEdge, event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();

      const startX = event.clientX;
      const startY = event.clientY;
      const start = { ...sizeRef.current };
      const maxWidth = Math.max(minWidth, window.innerWidth - 48);
      const maxHeight = Math.max(minHeight, Math.floor(window.innerHeight * 0.96));
      // 高度未固定时，取当前实际渲染高度作为起点
      const panel = event.currentTarget.parentElement;
      const startHeight = start.height ?? panel?.getBoundingClientRect().height ?? defaultHeight ?? minHeight;
      const startWidth = start.width ?? defaultWidth;
      let next: ResizeSize = { ...start };

      document.body.style.userSelect = "none";
      document.body.style.cursor =
        edge === "right" ? "ew-resize" : edge === "bottom" ? "ns-resize" : "nwse-resize";

      const onMove = (move: PointerEvent): void => {
        const dx = move.clientX - startX;
        const dy = move.clientY - startY;
        next = { ...start };

        if (edge === "right" || edge === "bottom-right") {
          next.width = clamp(startWidth + dx, minWidth, maxWidth);
          next.offsetX =
            anchor === "bottom-right"
              ? start.offsetX
              : start.offsetX + (next.width - startWidth) / 2;
        }
        if (edge === "bottom" || edge === "bottom-right") {
          next.height = clamp(startHeight + dy, minHeight, maxHeight);
          next.offsetY =
            anchor === "bottom-right"
              ? start.offsetY
              : start.offsetY + (next.height - startHeight) / 2;
        }
        setSize(next);
      };

      const onUp = (): void => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        persist(storageKey, next);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [anchor, defaultHeight, defaultWidth, minHeight, minWidth, setSize, storageKey],
  );

  const reset = useCallback(() => {
    const next: ResizeSize = { ...EMPTY, width: defaultWidth, height: defaultHeight ?? null };
    setSize(next);
    // 重置后回到 Tailwind max-* 约束：清空持久化的尺寸
    if (storageKey) {
      try {
        localStorage.removeItem(storageKey);
      } catch {
        // ignore
      }
    }
  }, [defaultHeight, defaultWidth, setSize, storageKey]);

  const getStyle = useCallback((): CSSProperties => {
    const style: CSSProperties = { width: size.width ?? defaultWidth };
    if (size.height !== null) style.height = size.height;
    if (size.offsetX || size.offsetY) {
      style.transform = `translate(${size.offsetX}px, ${size.offsetY}px)`;
    }
    return style;
  }, [defaultWidth, size]);

  return { size, startResize, reset, getStyle };
}

/** 透明拖拽手柄：贴在弹窗的右、下、右下；双击右下角恢复默认大小。 */
export function ResizeHandles({
  startResize,
  reset,
  className = "",
}: {
  startResize: (edge: ResizeEdge, event: ReactPointerEvent<HTMLElement>) => void;
  reset: () => void;
  className?: string;
}) {
  return (
    <>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整宽度"
        title="拖动调整宽度，双击恢复默认"
        onPointerDown={(event) => startResize("right", event)}
        className={"dialog-resize-handle dialog-resize-right " + className}
      />
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="拖动调整高度"
        title="拖动调整高度，双击恢复默认"
        onPointerDown={(event) => startResize("bottom", event)}
        className={"dialog-resize-handle dialog-resize-bottom " + className}
      />
      <div
        role="separator"
        aria-label="拖动调整大小"
        title="拖动调整大小，双击恢复默认"
        onPointerDown={(event) => startResize("bottom-right", event)}
        onDoubleClick={reset}
        className={"dialog-resize-handle dialog-resize-corner " + className}
      />
    </>
  );
}

/**
 * 给独立弹窗套一层缩放外壳：把原来的面板 div 换成它，children 原样保留。
 * ref 用 callback 合并，兼容原有 useDialogLayer 的焦点管理。
 */
export function ResizablePanel({
  storageKey,
  defaultWidth,
  defaultHeight,
  minWidth = 360,
  minHeight = 260,
  anchor = "center",
  className = "",
  style,
  panelRef,
  draggable = true,
  onPointerDown,
  onDoubleClick,
  children,
  ...rest
}: {
  storageKey: string;
  defaultWidth: number;
  defaultHeight?: number;
  minWidth?: number;
  minHeight?: number;
  anchor?: "center" | "bottom-right";
  className?: string;
  style?: CSSProperties;
  panelRef?: React.Ref<HTMLDivElement>;
  /** 是否允许按住标题栏区域拖动位置；默认开启 */
  draggable?: boolean;
  children: React.ReactNode;
} & Omit<React.HTMLAttributes<HTMLDivElement>, "style" | "children">) {
  const resize = useDialogResize({
    storageKey,
    defaultWidth,
    defaultHeight,
    minWidth,
    minHeight,
    anchor,
  });
  const drag = useDialogDrag({ storageKey: storageKey + ".pos" });
  const ownRef = useRef<HTMLDivElement | null>(null);

  const setRefs = useCallback(
    (node: HTMLDivElement | null) => {
      ownRef.current = node;
      if (typeof panelRef === "function") panelRef(node);
      else if (panelRef) (panelRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
    },
    [panelRef],
  );

  // 只认标题栏一带，避免拖正文时把整个弹窗带走；按钮/输入框仍保留原交互
  const isDragHandle = (event: React.MouseEvent<HTMLDivElement>): boolean => {
    if (event.clientY - event.currentTarget.getBoundingClientRect().top > 64) return false;
    return !(event.target as HTMLElement).closest(
      "button, input, textarea, a, select, [role=button]",
    );
  };
  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (draggable && isDragHandle(event)) drag.startDrag(event);
    onPointerDown?.(event);
  };
  const handleDoubleClick = (event: React.MouseEvent<HTMLDivElement>): void => {
    if (draggable && isDragHandle(event)) {
      event.stopPropagation();
      drag.reset();
    }
    onDoubleClick?.(event);
  };

  const resizeStyle = resize.getStyle();
  // 位置拖拽、外部传入的 transform 与缩放的居中补偿都是 transform，串起来避免互相覆盖
  const transform = [style?.transform, drag.style.transform, resizeStyle.transform]
    .filter(Boolean)
    .join(" ");
  return (
    <div
      {...rest}
      ref={setRefs}
      className={"relative " + className}
      style={{ ...style, ...resizeStyle, ...(transform ? { transform } : {}) }}
      onPointerDown={handlePointerDown}
      onDoubleClick={handleDoubleClick}
    >
      {children}
      <ResizeHandles startResize={resize.startResize} reset={resize.reset} />
    </div>
  );
}
