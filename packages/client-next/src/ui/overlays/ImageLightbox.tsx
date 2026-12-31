import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { Minus, Plus, RotateCcw, X } from "lucide-react";

const MIN_SCALE = 0.2;
const MAX_SCALE = 8;

interface ViewState {
  scale: number;
  x: number;
  y: number;
}

function clampScale(value: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));
}

function LightboxContent({
  src,
  alt,
  caption,
  onClose,
}: {
  src: string;
  alt?: string;
  caption?: string;
  onClose: () => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const viewRef = useRef<ViewState>({ scale: 1, x: 0, y: 0 });
  const [view, setView] = useState<ViewState>(viewRef.current);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);

  const applyView = (next: ViewState): void => {
    viewRef.current = next;
    setView(next);
  };

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      const prev = viewRef.current;
      const factor = Math.exp(-event.deltaY * 0.0015);
      const nextScale = clampScale(prev.scale * factor);
      if (nextScale === prev.scale) return;
      let nextX = prev.x;
      let nextY = prev.y;
      const rect = imageRef.current?.getBoundingClientRect();
      if (rect) {
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const ratio = (prev.scale - nextScale) / prev.scale;
        nextX = prev.x + (event.clientX - centerX) * ratio;
        nextY = prev.y + (event.clientY - centerY) * ratio;
      }
      applyView({ scale: nextScale, x: nextX, y: nextY });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const zoomBy = (factor: number): void => {
    const prev = viewRef.current;
    const nextScale = clampScale(prev.scale * factor);
    if (nextScale === prev.scale) return;
    const ratio = nextScale / prev.scale;
    applyView({ scale: nextScale, x: prev.x * ratio, y: prev.y * ratio });
  };

  const resetView = (): void => {
    applyView({ scale: 1, x: 0, y: 0 });
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLImageElement>): void => {
    if (event.button !== 0) return;
    event.stopPropagation();
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: viewRef.current.x,
      originY: viewRef.current.y,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 忽略不支持捕获的环境
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLImageElement>): void => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    applyView({
      ...viewRef.current,
      x: drag.originX + event.clientX - drag.startX,
      y: drag.originY + event.clientY - drag.startY,
    });
  };

  const finishPointerDrag = (event: ReactPointerEvent<HTMLImageElement>): void => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // 已释放
    }
  };

  return (
    <div
      ref={containerRef}
      role="dialog"
      aria-modal="true"
      aria-label={alt ? `图片预览：${alt}` : "图片预览"}
      data-testid="image-lightbox"
      className="fixed inset-0 z-[200] flex flex-col items-center justify-center overflow-hidden bg-black/85 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <button
        type="button"
        aria-label="关闭图片预览"
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
        className="absolute right-4 top-4 z-10 inline-flex h-9 w-9 items-center justify-center rounded-full bg-black/40 text-white transition hover:bg-black/65 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
      >
        <X size={18} />
      </button>
      <img
        ref={imageRef}
        src={src}
        alt={alt || "图片"}
        draggable={false}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => {
          event.stopPropagation();
          resetView();
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishPointerDrag}
        onPointerCancel={finishPointerDrag}
        style={{
          transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
        }}
        className={`max-h-[88vh] max-w-[94vw] touch-none select-none rounded-xl object-contain shadow-2xl ${
          view.scale > 1 ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in"
        }`}
      />
      {caption ? (
        <div
          onClick={(event) => event.stopPropagation()}
          className="mt-3 max-w-[min(720px,92vw)] truncate rounded-lg bg-black/40 px-3 py-1.5 text-[12px] text-white/90"
        >
          {caption}
        </div>
      ) : null}
      <div
        role="toolbar"
        aria-label="图片缩放"
        onClick={(event) => event.stopPropagation()}
        className="absolute bottom-4 left-1/2 z-10 flex -translate-x-1/2 items-center gap-0.5 rounded-full border border-white/10 bg-black/60 px-1.5 py-1 text-white shadow-lg backdrop-blur"
      >
        <button
          type="button"
          aria-label="缩小图片"
          title="缩小（滚轮向下）"
          onClick={() => zoomBy(1 / 1.25)}
          className="inline-flex h-7 w-7 items-center justify-center rounded-full transition hover:bg-white/15"
        >
          <Minus size={14} />
        </button>
        <button
          type="button"
          aria-label="重置缩放"
          title="重置缩放（双击图片）"
          onClick={resetView}
          className="inline-flex h-7 min-w-12 items-center justify-center gap-1 rounded-full px-2 text-[11.5px] tabular-nums transition hover:bg-white/15"
        >
          {Math.round(view.scale * 100)}%
          <RotateCcw size={11} className="opacity-70" />
        </button>
        <button
          type="button"
          aria-label="放大图片"
          title="放大（滚轮向上）"
          onClick={() => zoomBy(1.25)}
          className="inline-flex h-7 w-7 items-center justify-center rounded-full transition hover:bg-white/15"
        >
          <Plus size={14} />
        </button>
      </div>
    </div>
  );
}

/** 全屏图片灯箱：点击聊天/产物里的图片放大查看，支持滚轮缩放、拖拽平移，点遮罩或 Esc 关闭。 */
export function ImageLightbox({
  open,
  src,
  alt,
  caption,
  onClose,
}: {
  open: boolean;
  src: string | undefined;
  alt?: string;
  caption?: string;
  onClose: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open || !src) return null;

  return createPortal(
    <LightboxContent
      key={src}
      src={src}
      alt={alt}
      caption={caption}
      onClose={onClose}
    />,
    document.body,
  );
}

export default ImageLightbox;
