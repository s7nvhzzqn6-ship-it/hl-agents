import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from "react";
import { cn } from "../../ui/kit/index.ts";

const PANE_WIDTH_VAR = "--connections-pane-width";

export interface ResizeHandleProps {
  role: "separator";
  "aria-orientation": "vertical";
  "aria-label": string;
  "aria-valuemin": number;
  "aria-valuemax": number;
  "aria-valuenow": number;
  tabIndex: 0;
  title: string;
  onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerUp: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerCancel: (event: PointerEvent<HTMLDivElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onDoubleClick: () => void;
}

export function useResizablePane({
  storageKey,
  defaultWidth,
  minWidth = 240,
  maxWidth = 520,
  minDetailWidth = 360,
}: {
  storageKey: string;
  defaultWidth: number;
  minWidth?: number;
  maxWidth?: number;
  minDetailWidth?: number;
}): {
  containerRef: RefObject<HTMLDivElement | null>;
  width: number;
  dragging: boolean;
  paneStyle: CSSProperties;
  handleProps: ResizeHandleProps;
} {
  const [width, setWidth] = useState<number>(() => {
    try {
      const raw = window.localStorage.getItem(storageKey);
      const parsed = raw ? Number(raw) : Number.NaN;
      if (Number.isFinite(parsed)) return Math.min(Math.max(parsed, minWidth), maxWidth);
    } catch {
      // 本地存储不可用时使用默认宽度
    }
    return defaultWidth;
  });
  const [dragging, setDragging] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    startX: number;
    startWidth: number;
    pointerId: number;
  } | null>(null);

  const clamp = useCallback(
    (value: number, containerWidth?: number): number => {
      let upper = maxWidth;
      if (containerWidth && containerWidth > 0) {
        const detailReserve = Math.min(minDetailWidth, Math.max(180, containerWidth * 0.4));
        upper = Math.max(minWidth, Math.min(maxWidth, containerWidth - detailReserve));
      }
      return Math.round(Math.min(Math.max(value, minWidth), upper));
    },
    [maxWidth, minDetailWidth, minWidth],
  );

  useEffect(() => {
    try {
      window.localStorage.setItem(storageKey, String(width));
    } catch {
      // 忽略私有模式等写入失败
    }
  }, [storageKey, width]);

  useEffect(() => {
    const node = containerRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      setWidth((current) => {
        const next = clamp(current, node.clientWidth);
        return next === current ? current : next;
      });
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [clamp]);

  useEffect(() => {
    if (!dragging) return;
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    return () => {
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
    };
  }, [dragging]);

  const endDrag = useCallback((target?: HTMLDivElement, pointerId?: number): void => {
    if (!dragRef.current) return;
    if (target && pointerId !== undefined) {
      try {
        if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
      } catch {
        // 忽略释放捕获失败
      }
    }
    dragRef.current = null;
    setDragging(false);
  }, []);

  const handleProps: ResizeHandleProps = {
    role: "separator",
    "aria-orientation": "vertical",
    "aria-label": "拖动调整列表宽度",
    "aria-valuemin": minWidth,
    "aria-valuemax": maxWidth,
    "aria-valuenow": Math.round(width),
    tabIndex: 0,
    title: "拖动调整列表宽度，双击恢复默认",
    onPointerDown: (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      dragRef.current = {
        startX: event.clientX,
        startWidth: width,
        pointerId: event.pointerId,
      };
      setDragging(true);
    },
    onPointerMove: (event) => {
      const drag = dragRef.current;
      if (!drag) return;
      setWidth(clamp(drag.startWidth + event.clientX - drag.startX, containerRef.current?.clientWidth));
    },
    onPointerUp: (event) => endDrag(event.currentTarget, event.pointerId),
    onPointerCancel: (event) => endDrag(event.currentTarget, event.pointerId),
    onKeyDown: (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home") return;
      event.preventDefault();
      setWidth((current) => {
        if (event.key === "Home") return clamp(defaultWidth, containerRef.current?.clientWidth);
        const delta = event.key === "ArrowRight" ? 16 : -16;
        return clamp(current + delta, containerRef.current?.clientWidth);
      });
    },
    onDoubleClick: () => {
      setWidth(clamp(defaultWidth, containerRef.current?.clientWidth));
    },
  };

  return {
    containerRef,
    width,
    dragging,
    paneStyle: { [PANE_WIDTH_VAR]: `${width}px` } as CSSProperties,
    handleProps,
  };
}

export function ResizeHandle({
  handleProps,
  dragging,
  className,
}: {
  handleProps: ResizeHandleProps;
  dragging: boolean;
  className?: string;
}) {
  return (
    <div
      {...handleProps}
      className={cn(
        "group relative hidden w-2 shrink-0 cursor-col-resize touch-none select-none items-center justify-center focus-visible:outline-none md:flex",
        className,
      )}
    >
      <span
        className={cn(
          "h-full w-px bg-[var(--hairline)] transition-all duration-150 group-hover:w-0.5 group-hover:bg-[var(--accent)] group-focus-visible:w-0.5 group-focus-visible:bg-[var(--focus)]",
          dragging && "w-0.5 bg-[var(--accent)]",
        )}
      />
    </div>
  );
}

export function resizablePaneClass(base: string): string {
  return cn(base, "w-full md:w-[var(--connections-pane-width)]");
}
