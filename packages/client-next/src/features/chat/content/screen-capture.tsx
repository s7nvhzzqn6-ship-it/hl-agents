import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent, ReactNode } from "react";
import { createPortal } from "react-dom";

type Point = { x: number; y: number };
type Rect = { x: number; y: number; width: number; height: number };
type Display = { left: number; top: number; width: number; height: number };
export type Frame = { source: HTMLCanvasElement; display: Display };
type Tool = "select" | "rect" | "ellipse" | "arrow" | "pen" | "mosaic" | "text";
type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

type Annotation =
  | { kind: "rect" | "ellipse"; x: number; y: number; w: number; h: number; color: string; width: number }
  | { kind: "arrow"; x1: number; y1: number; x2: number; y2: number; color: string; width: number }
  | { kind: "pen"; points: Point[]; color: string; width: number }
  | { kind: "mosaic"; x: number; y: number; w: number; h: number; image: HTMLCanvasElement }
  | { kind: "text"; x: number; y: number; text: string; color: string; size: number };

type Interaction =
  | { kind: "draw"; start: Point }
  | { kind: "move"; start: Point; origin: Rect }
  | { kind: "resize"; start: Point; origin: Rect; handle: Handle }
  | { kind: "annotate"; start: Point }
  | null;

const TOP_RESERVE = 56;
const BOTTOM_RESERVE = 64;
const MARGIN = 24;
const MIN_SIZE = 8;
const COLORS = ["#ef4444", "#f59e0b", "#facc15", "#22c55e", "#3b82f6", "#ffffff", "#18181b"];
const WIDTHS = [2, 4, 7];
const HANDLES: Handle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

function fitToViewport(width: number, height: number): Display {
  const areaHeight = Math.max(1, window.innerHeight - TOP_RESERVE - BOTTOM_RESERVE);
  const maxWidth = Math.max(1, window.innerWidth - MARGIN * 2);
  const maxHeight = Math.max(1, areaHeight - MARGIN * 2);
  const scale = Math.min(maxWidth / width, maxHeight / height, 1);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  return {
    left: Math.round((window.innerWidth - w) / 2),
    top: Math.round(TOP_RESERVE + (areaHeight - h) / 2),
    width: w,
    height: h,
  };
}

function fileName(): string {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `screenshot-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.png`;
}

function rectFrom(a: Point, b: Point): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
}

function inside(point: Point, rect: Rect | null): boolean {
  return Boolean(
    rect &&
      point.x >= rect.x && point.x <= rect.x + rect.width &&
      point.y >= rect.y && point.y <= rect.y + rect.height,
  );
}

function clampToRect(point: Point, rect: Rect): Point {
  return {
    x: clamp(point.x, rect.x, rect.x + rect.width),
    y: clamp(point.y, rect.y, rect.y + rect.height),
  };
}

function clampToDisplay(point: Point, display: Display): Point {
  return {
    x: clamp(point.x, display.left, display.left + display.width),
    y: clamp(point.y, display.top, display.top + display.height),
  };
}

function handlePoint(rect: Rect, handle: Handle): Point {
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  const x = handle.includes("w") ? rect.x : handle.includes("e") ? rect.x + rect.width : cx;
  const y = handle.includes("n") ? rect.y : handle.includes("s") ? rect.y + rect.height : cy;
  return { x, y };
}

function hitHandle(rect: Rect, point: Point): Handle | null {
  for (const handle of HANDLES) {
    const p = handlePoint(rect, handle);
    if (Math.abs(point.x - p.x) <= 7 && Math.abs(point.y - p.y) <= 7) return handle;
  }
  return null;
}

function resizeRect(origin: Rect, handle: Handle, dx: number, dy: number, display: Display): Rect {
  let { x, y, width, height } = origin;
  if (handle.includes("w")) { x = origin.x + dx; width = origin.width - dx; }
  if (handle.includes("e")) { width = origin.width + dx; }
  if (handle.includes("n")) { y = origin.y + dy; height = origin.height - dy; }
  if (handle.includes("s")) { height = origin.height + dy; }
  if (width < MIN_SIZE) { if (handle.includes("w")) x = origin.x + origin.width - MIN_SIZE; width = MIN_SIZE; }
  if (height < MIN_SIZE) { if (handle.includes("n")) y = origin.y + origin.height - MIN_SIZE; height = MIN_SIZE; }
  x = clamp(x, display.left, display.left + display.width - MIN_SIZE);
  y = clamp(y, display.top, display.top + display.height - MIN_SIZE);
  width = Math.min(width, display.left + display.width - x);
  height = Math.min(height, display.top + display.height - y);
  return { x, y, width, height };
}

function snapRect(rect: Rect, display: Display): Rect {
  const threshold = 6;
  const right = display.left + display.width;
  const bottom = display.top + display.height;
  let { x, y, width, height } = rect;
  if (Math.abs(x - display.left) <= threshold) { width += x - display.left; x = display.left; }
  if (Math.abs(y - display.top) <= threshold) { height += y - display.top; y = display.top; }
  if (Math.abs(x + width - right) <= threshold) width = right - x;
  if (Math.abs(y + height - bottom) <= threshold) height = bottom - y;
  return { x, y, width, height };
}

function paintAnnotations(
  ctx: CanvasRenderingContext2D,
  list: Annotation[],
  origin: Point,
  scaleX: number,
  scaleY: number,
): void {
  const X = (value: number): number => (value - origin.x) * scaleX;
  const Y = (value: number): number => (value - origin.y) * scaleY;
  const SX = (value: number): number => value * scaleX;
  const SY = (value: number): number => value * scaleY;
  const line = (scaleX + scaleY) / 2;
  for (const item of list) {
    ctx.save();
    ctx.lineWidth = Math.max(1, ("width" in item ? item.width : 3) * line);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (item.kind === "rect" || item.kind === "ellipse") {
      ctx.strokeStyle = item.color;
      if (item.kind === "rect") ctx.strokeRect(X(item.x), Y(item.y), SX(item.w), SY(item.h));
      else {
        ctx.beginPath();
        ctx.ellipse(X(item.x) + SX(item.w) / 2, Y(item.y) + SY(item.h) / 2, SX(item.w) / 2, SY(item.h) / 2, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
    } else if (item.kind === "arrow") {
      const x1 = X(item.x1), y1 = Y(item.y1), x2 = X(item.x2), y2 = Y(item.y2);
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const head = Math.max(8, ctx.lineWidth * 3);
      ctx.strokeStyle = item.color;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - head * Math.cos(angle - Math.PI / 6), y2 - head * Math.sin(angle - Math.PI / 6));
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - head * Math.cos(angle + Math.PI / 6), y2 - head * Math.sin(angle + Math.PI / 6));
      ctx.stroke();
    } else if (item.kind === "pen") {
      ctx.strokeStyle = item.color;
      ctx.beginPath();
      item.points.forEach((point, index) => {
        if (index === 0) ctx.moveTo(X(point.x), Y(point.y));
        else ctx.lineTo(X(point.x), Y(point.y));
      });
      ctx.stroke();
    } else if (item.kind === "mosaic") {
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(item.image, X(item.x), Y(item.y), SX(item.w), SY(item.h));
    } else if (item.kind === "text") {
      ctx.fillStyle = item.color;
      ctx.font = `600 ${Math.max(1, item.size * scaleY)}px -apple-system, "Segoe UI", sans-serif`;
      ctx.textBaseline = "top";
      ctx.fillText(item.text, X(item.x), Y(item.y));
    }
    ctx.restore();
  }
}

function makeMosaic(source: HTMLCanvasElement, display: Display, rect: Rect): HTMLCanvasElement {
  const scaleX = source.width / display.width;
  const scaleY = source.height / display.height;
  const sx = clamp((rect.x - display.left) * scaleX, 0, source.width - 1);
  const sy = clamp((rect.y - display.top) * scaleY, 0, source.height - 1);
  const sw = Math.max(1, Math.min(source.width - sx, rect.width * scaleX));
  const sh = Math.max(1, Math.min(source.height - sy, rect.height * scaleY));
  const tiny = document.createElement("canvas");
  tiny.width = Math.max(2, Math.round(sw / 7));
  tiny.height = Math.max(2, Math.round(sh / 7));
  tiny.getContext("2d")?.drawImage(source, sx, sy, sw, sh, 0, 0, tiny.width, tiny.height);
  return tiny;
}

function exportImage(frame: Frame, rect: Rect, annotations: Annotation[]): HTMLCanvasElement {
  const { source, display } = frame;
  const scaleX = source.width / display.width;
  const scaleY = source.height / display.height;
  const sx = clamp(Math.round((rect.x - display.left) * scaleX), 0, source.width - 1);
  const sy = clamp(Math.round((rect.y - display.top) * scaleY), 0, source.height - 1);
  const sw = Math.max(1, Math.min(source.width - sx, Math.round(rect.width * scaleX)));
  const sh = Math.max(1, Math.min(source.height - sy, Math.round(rect.height * scaleY)));
  const output = document.createElement("canvas");
  output.width = sw;
  output.height = sh;
  const ctx = output.getContext("2d");
  if (ctx) {
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, sw, sh);
    ctx.clip();
    paintAnnotations(ctx, annotations, { x: rect.x, y: rect.y }, scaleX, scaleY);
    ctx.restore();
  }
  return output;
}

function Glyph({ name, size = 17 }: { name: Tool | "undo" | "check" | "close"; size?: number }) {
  const paths: Record<string, ReactNode> = {
    select: <path d="M5 3.5 18.5 12l-6.3 1.4L9.5 20 5 3.5Z" />,
    rect: <rect x="4" y="5.5" width="16" height="13" rx="1.5" />,
    ellipse: <ellipse cx="12" cy="12" rx="8" ry="6.5" />,
    arrow: <><path d="M4 20 20 4" /><path d="M20 4h-7M20 4v7" /></>,
    pen: <><path d="m4 20 4.5-1 11-11-3.5-3.5-11 11L4 20Z" /><path d="m14.5 6 3.5 3.5" /></>,
    mosaic: <><rect x="4" y="4" width="7" height="7" rx="1" /><rect x="13" y="4" width="7" height="7" rx="1" /><rect x="4" y="13" width="7" height="7" rx="1" /><rect x="13" y="13" width="7" height="7" rx="1" /></>,
    text: <><path d="M5 6h14M12 6v13M9 19h6" /></>,
    undo: <><path d="M9 7 5 11l4 4" /><path d="M5 11h8a5.5 5.5 0 0 1 0 11h-3" /></>,
    check: <path d="m5 12.5 4.5 4.5L19 7" />,
    close: <path d="m6 6 12 12M18 6 6 18" />,
  };
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  );
}

const TOOLS: { id: Tool; label: string }[] = [
  { id: "select", label: "选择 / 调整选区" },
  { id: "rect", label: "矩形" },
  { id: "ellipse", label: "椭圆" },
  { id: "arrow", label: "箭头" },
  { id: "pen", label: "画笔" },
  { id: "mosaic", label: "马赛克" },
  { id: "text", label: "文字" },
];

export function CaptureOverlay({
  frame,
  onCancel,
  onConfirm,
  fullViewport = false,
  onPresented,
}: {
  frame: Frame;
  onCancel: () => void;
  onConfirm: (file: File) => void;
  /** 桌面全屏截图窗口：画面铺满整个窗口，不再按视口居中缩放 */
  fullViewport?: boolean;
  /** 首帧绘制到画布后通知宿主显示窗口，避免先黑屏再出现截图 */
  onPresented?: () => void;
}) {
  const { source } = frame;
  const [display, setDisplay] = useState<Display>(frame.display);
  const [rect, setRect] = useState<Rect | null>(null);
  const [tool, setTool] = useState<Tool>("select");
  const [color, setColor] = useState(COLORS[0]);
  const [strokeWidth, setStrokeWidth] = useState(WIDTHS[1]);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [draft, setDraft] = useState<Annotation | null>(null);
  const [mouse, setMouse] = useState<Point | null>(null);
  const [textInput, setTextInput] = useState<{ point: Point; value: string } | null>(null);
  const [showStyle, setShowStyle] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const interaction = useRef<Interaction>(null);
  const rectRef = useRef<Rect | null>(null);
  const draftRef = useRef<Annotation | null>(null);
  const textCommitted = useRef(false);
  const committedRef = useRef(false);
  const presentedRef = useRef(false);
  const onPresentedRef = useRef(onPresented);
  useEffect(() => {
    onPresentedRef.current = onPresented;
  }, [onPresented]);

  const sourceCtx = useRef<CanvasRenderingContext2D | null>(source.getContext("2d"));
  const scaleX = source.width / display.width;
  const scaleY = source.height / display.height;

  const updateRect = (value: Rect | null): void => {
    rectRef.current = value;
    setRect(value);
  };
  const updateDraft = (value: Annotation | null): void => {
    draftRef.current = value;
    setDraft(value);
  };

  useEffect(() => {
    const focusRoot = (): void => rootRef.current?.focus();
    focusRoot();
    window.addEventListener("focus", focusRoot);
    const timer = setTimeout(focusRoot, 0);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", focusRoot);
    };
  }, []);

  useEffect(() => {
    const onResize = (): void => {
      // 视口变化后旧的选区/标注坐标不再对应画面，清空回到框选态
      setDisplay(
        fullViewport
          ? { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
          : fitToViewport(source.width, source.height),
      );
      interaction.current = null;
      rectRef.current = null;
      draftRef.current = null;
      setRect(null);
      setAnnotations([]);
      setDraft(null);
      setTextInput(null);
      setMouse(null);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [source, fullViewport]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const width = window.innerWidth;
    const height = window.innerHeight;
    const pixelWidth = Math.round(width * dpr);
    const pixelHeight = Math.round(height * dpr);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(source, display.left, display.top, display.width, display.height);
    ctx.fillStyle = "rgba(0, 0, 0, 0.55)";
    ctx.fillRect(0, 0, width, height);

    const current = rectRef.current;
    if (current && current.width >= 2 && current.height >= 2) {
      const sx = clamp((current.x - display.left) * scaleX, 0, source.width - 1);
      const sy = clamp((current.y - display.top) * scaleY, 0, source.height - 1);
      const sw = Math.max(1, Math.min(source.width - sx, current.width * scaleX));
      const sh = Math.max(1, Math.min(source.height - sy, current.height * scaleY));
      ctx.drawImage(source, sx, sy, sw, sh, current.x, current.y, current.width, current.height);
      ctx.save();
      ctx.beginPath();
      ctx.rect(current.x, current.y, current.width, current.height);
      ctx.clip();
      const list = draftRef.current ? [...annotations, draftRef.current] : annotations;
      paintAnnotations(ctx, list, { x: 0, y: 0 }, 1, 1);
      ctx.restore();

      ctx.strokeStyle = "rgba(255,255,255,0.95)";
      ctx.lineWidth = 1;
      ctx.strokeRect(current.x + 0.5, current.y + 0.5, current.width - 1, current.height - 1);
      for (const handle of HANDLES) {
        const p = handlePoint(current, handle);
        ctx.fillStyle = "#ffffff";
        ctx.strokeStyle = "#3f3f46";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }

      const label = `${Math.max(1, Math.round(current.width * scaleX))} × ${Math.max(1, Math.round(current.height * scaleY))}`;
      ctx.font = '12px -apple-system, "Segoe UI", sans-serif';
      const textWidth = ctx.measureText(label).width;
      const labelY = current.y > 30 ? current.y - 26 : current.y + 6;
      ctx.fillStyle = "rgba(9,9,11,0.88)";
      ctx.fillRect(current.x, labelY, textWidth + 16, 21);
      ctx.fillStyle = "#ffffff";
      ctx.textBaseline = "middle";
      ctx.fillText(label, current.x + 8, labelY + 11);
    }

    if (!current && mouse && mouse.x >= display.left && mouse.x <= display.left + display.width && mouse.y >= display.top && mouse.y <= display.top + display.height) {
      const px = clamp(Math.floor((mouse.x - display.left) * scaleX), 0, source.width - 1);
      const py = clamp(Math.floor((mouse.y - display.top) * scaleY), 0, source.height - 1);
      const size = 104;
      const zoom = 9;
      const mx = clamp(mouse.x + 18, 4, width - size - 4);
      const my = clamp(mouse.y + 18, 4, height - size - 24);
      ctx.save();
      ctx.beginPath();
      ctx.arc(mx + size / 2, my + size / 2, size / 2, 0, Math.PI * 2);
      ctx.clip();
      ctx.imageSmoothingEnabled = false;
      const sample = size / zoom;
      ctx.drawImage(
        source,
        clamp(px - sample / 2, 0, Math.max(0, source.width - sample)),
        clamp(py - sample / 2, 0, Math.max(0, source.height - sample)),
        sample, sample,
        mx, my, size, size,
      );
      ctx.restore();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(mx + size / 2, my + size / 2, size / 2, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = "rgba(255,255,255,0.75)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(mx + size / 2, my + 10);
      ctx.lineTo(mx + size / 2, my + size - 10);
      ctx.moveTo(mx + 10, my + size / 2);
      ctx.lineTo(mx + size - 10, my + size / 2);
      ctx.stroke();
      const data = sourceCtx.current?.getImageData(px, py, 1, 1).data;
      const hex = data
        ? "#" + [data[0], data[1], data[2]].map((value) => value.toString(16).padStart(2, "0")).join("").toUpperCase()
        : "";
      ctx.fillStyle = "rgba(9,9,11,0.9)";
      ctx.fillRect(mx, my + size + 3, size, 19);
      ctx.fillStyle = "#ffffff";
      ctx.font = '11px ui-monospace, "SFMono-Regular", Consolas, monospace';
      ctx.textBaseline = "middle";
      ctx.fillText(`${px}, ${py}  ${hex}`, mx + 6, my + size + 13);
    }
    if (!presentedRef.current) {
      presentedRef.current = true;
      onPresentedRef.current?.();
    }
  }, [frame, annotations, draft, rect, mouse, scaleX, scaleY, display, source]);

  const commit = (): void => {
    if (committedRef.current) return;
    const current = rectRef.current;
    if (!current || current.width < MIN_SIZE || current.height < MIN_SIZE) return;
    committedRef.current = true;
    const output = exportImage(frame, current, annotations);
    output.toBlob((blob) => {
      if (blob) onConfirm(new File([blob], fileName(), { type: "image/png" }));
    }, "image/png");
  };

  const commitText = (): void => {
    if (textCommitted.current || !textInput?.value.trim()) {
      setTextInput(null);
      return;
    }
    textCommitted.current = true;
    setAnnotations((prev) => [
      ...prev,
      { kind: "text", x: textInput.point.x, y: textInput.point.y, text: textInput.value.trim(), color, size: 16 },
    ]);
    setTextInput(null);
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    if (textInput) commitText();
    const point = { x: event.clientX, y: event.clientY };
    const current = rectRef.current;

    if (tool === "text") {
      if (inside(point, current)) {
        textCommitted.current = false;
        setTextInput({ point, value: "" });
      }
      return;
    }

    if (!current) {
      const start = clampToDisplay(point, display);
      updateRect({ x: start.x, y: start.y, width: 0, height: 0 });
      interaction.current = { kind: "draw", start };
    } else if (tool === "select") {
      const handle = hitHandle(current, point);
      if (handle) interaction.current = { kind: "resize", start: point, origin: current, handle };
      else if (inside(point, current)) interaction.current = { kind: "move", start: point, origin: current };
      else {
        const start = clampToDisplay(point, display);
        updateRect({ x: start.x, y: start.y, width: 0, height: 0 });
        setAnnotations([]);
        updateDraft(null);
        interaction.current = { kind: "draw", start };
      }
    } else if (inside(point, current)) {
      const start = clampToRect(point, current);
      interaction.current = { kind: "annotate", start };
      if (tool === "pen") updateDraft({ kind: "pen", points: [start], color, width: strokeWidth });
      else if (tool === "mosaic") updateDraft({ kind: "mosaic", x: start.x, y: start.y, w: 0, h: 0, image: makeMosaic(source, display, { x: start.x, y: start.y, width: 1, height: 1 }) });
      else if (tool === "rect" || tool === "ellipse") updateDraft({ kind: tool, x: start.x, y: start.y, w: 0, h: 0, color, width: strokeWidth });
      else updateDraft({ kind: "arrow", x1: start.x, y1: start.y, x2: start.x, y2: start.y, color, width: strokeWidth });
    }
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const point = { x: event.clientX, y: event.clientY };
    // 放大镜只在框选阶段有意义；已有选区时避免每次移动都触发全屏重绘
    if (!rectRef.current) setMouse(point);
    const active = interaction.current;
    if (!active) return;
    if (active.kind === "draw") {
      updateRect(snapRect(rectFrom(active.start, clampToDisplay(point, display)), display));
    } else if (active.kind === "move") {
      const x = clamp(active.origin.x + point.x - active.start.x, display.left, display.left + display.width - active.origin.width);
      const y = clamp(active.origin.y + point.y - active.start.y, display.top, display.top + display.height - active.origin.height);
      updateRect({ ...active.origin, x, y });
    } else if (active.kind === "resize") {
      updateRect(resizeRect(active.origin, active.handle, point.x - active.start.x, point.y - active.start.y, display));
    } else if (active.kind === "annotate") {
      const current = rectRef.current;
      if (!current) return;
      const end = clampToRect(point, current);
      const activeDraft = draftRef.current;
      if (tool === "pen" && activeDraft?.kind === "pen") {
        updateDraft({ ...activeDraft, points: [...activeDraft.points, end] });
      } else if (tool === "mosaic") {
        const box = rectFrom(active.start, end);
        updateDraft({ kind: "mosaic", x: box.x, y: box.y, w: box.width, h: box.height, image: makeMosaic(source, display, box) });
      } else if ((tool === "rect" || tool === "ellipse") && activeDraft && (activeDraft.kind === "rect" || activeDraft.kind === "ellipse")) {
        const box = rectFrom(active.start, end);
        updateDraft({ ...activeDraft, x: box.x, y: box.y, w: box.width, h: box.height });
      } else if (tool === "arrow") {
        let dx = end.x - active.start.x;
        let dy = end.y - active.start.y;
        if (event.shiftKey) {
          const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
          const length = Math.hypot(dx, dy);
          dx = Math.cos(angle) * length;
          dy = Math.sin(angle) * length;
        }
        updateDraft({ kind: "arrow", x1: active.start.x, y1: active.start.y, x2: active.start.x + dx, y2: active.start.y + dy, color, width: strokeWidth });
      }
    }
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>): void => {
    const active = interaction.current;
    if (!active) return;
    if (active.kind === "draw") {
      const current = rectRef.current;
      if (!current || current.width < MIN_SIZE || current.height < MIN_SIZE) updateRect(null);
    } else if (active.kind === "annotate") {
      const activeDraft = draftRef.current;
      if (activeDraft) {
        const meaningful = activeDraft.kind === "pen"
          ? activeDraft.points.length > 1
          : activeDraft.kind === "arrow"
            ? Math.hypot(activeDraft.x2 - activeDraft.x1, activeDraft.y2 - activeDraft.y1) > 4
            : "w" in activeDraft && activeDraft.w > 3 && activeDraft.h > 3;
        if (meaningful) setAnnotations((prev) => [...prev, activeDraft]);
      }
      updateDraft(null);
    }
    interaction.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const handlePointerCancel = (): void => {
    // 触摸/失焦打断时丢弃当前草稿，避免交互状态卡死
    interaction.current = null;
    updateDraft(null);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    // 焦点留在工具栏按钮上时，Enter/空格交给按钮自身避免重复触发；其余快捷键仍需生效
    if ((event.target as HTMLElement | null)?.tagName === "BUTTON" && (event.key === "Enter" || event.key === " ")) return;
    if (event.key === "Escape") { event.preventDefault(); onCancel(); }
    else if (event.key === "Enter") { event.preventDefault(); commit(); }
    else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      event.preventDefault();
      setAnnotations((prev) => prev.slice(0, -1));
    } else if (event.key >= "1" && event.key <= "7") {
      event.preventDefault();
      const next = TOOLS[Number(event.key) - 1].id;
      setTool(next);
      setShowStyle(next === "rect" || next === "ellipse" || next === "arrow" || next === "pen");
    }
  };

  const handleTextKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    event.stopPropagation();
    if (event.key === "Enter") { event.preventDefault(); commitText(); }
    else if (event.key === "Escape") { event.preventDefault(); textCommitted.current = true; setTextInput(null); }
  };

  const current = rect;
  const toolbarY = current && current.y + current.height + 56 > window.innerHeight
    ? Math.max(8, current.y - 52)
    : current ? current.y + current.height + 10 : window.innerHeight - 62;
  const toolbarX = current
    ? clamp(current.x + current.width / 2 - 205, 8, Math.max(8, window.innerWidth - 418))
    : Math.max(8, window.innerWidth / 2 - 205);
  const styleVisible = showStyle && tool !== "select" && tool !== "mosaic" && tool !== "text";

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      role="presentation"
      data-testid="screen-capture-overlay"
      className="fixed inset-0 z-[10000] select-none outline-none"
      style={{ touchAction: "none", cursor: tool === "select" && current ? "default" : "crosshair" }}
      onKeyDown={handleKeyDown}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
    >
      <canvas ref={canvasRef} className="absolute inset-0" />
      <div className="pointer-events-none absolute inset-x-0 top-3 text-center text-[12px] text-white/75">
        {current ? "拖动选区或控制点调整范围 · 数字键 1-7 切换工具 · Ctrl+Z 撤销 · Enter 完成" : "拖拽框选 · 移动到边缘自动吸附 · Esc 取消"}
      </div>

      {textInput ? (
        <input
          autoFocus
          value={textInput.value}
          onChange={(event) => setTextInput({ ...textInput, value: event.target.value })}
          onBlur={commitText}
          onKeyDown={handleTextKeyDown}
          onPointerDown={(event) => event.stopPropagation()}
          placeholder="输入文字，回车确认"
          className="absolute z-20 w-48 rounded-md border border-white/60 bg-white px-2 py-1 text-[14px] text-zinc-900 shadow-lg outline-none"
          style={{ left: textInput.point.x, top: textInput.point.y }}
        />
      ) : null}

      {styleVisible ? (
        <div
          className="absolute z-20 flex items-center gap-2 rounded-xl border border-white/10 bg-zinc-900/95 px-3 py-1.5 shadow-xl"
          style={{ left: toolbarX, top: current && toolbarY < window.innerHeight / 2 ? toolbarY + 42 : toolbarY - 42 }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <div className="flex items-center gap-1.5">
            {COLORS.map((item) => (
              <button
                key={item}
                type="button"
                aria-label={`颜色 ${item}`}
                onClick={() => setColor(item)}
                className={`h-4 w-4 rounded-full border ${color === item ? "ring-2 ring-white ring-offset-1 ring-offset-zinc-900" : "border-white/30"}`}
                style={{ background: item }}
              />
            ))}
          </div>
          <span className="h-4 w-px bg-white/20" />
          <div className="flex items-center gap-1">
            {WIDTHS.map((item) => (
              <button
                key={item}
                type="button"
                aria-label={`粗细 ${item}`}
                onClick={() => setStrokeWidth(item)}
                className={`flex h-5 w-5 items-center justify-center rounded ${strokeWidth === item ? "bg-white/20" : "hover:bg-white/10"}`}
              >
                <span className="rounded-full bg-white" style={{ width: item + 2, height: item + 2 }} />
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div
        className="absolute z-20 flex items-center gap-0.5 rounded-xl border border-white/10 bg-zinc-900/95 px-1.5 py-1 text-white shadow-2xl"
        style={{ left: toolbarX, top: toolbarY }}
        onPointerDown={(event) => event.stopPropagation()}
      >
        {TOOLS.map((item, index) => (
          <button
            key={item.id}
            type="button"
            title={item.label + (index < 7 ? ` (${index + 1})` : "")}
            aria-label={item.label}
            onClick={() => {
              setTool(item.id);
              setShowStyle(item.id === "rect" || item.id === "ellipse" || item.id === "arrow" || item.id === "pen");
            }}
            className={`flex h-8 w-8 items-center justify-center rounded-lg transition ${tool === item.id ? "bg-white text-zinc-900" : "text-zinc-300 hover:bg-white/10 hover:text-white"}`}
          >
            <Glyph name={item.id} />
          </button>
        ))}
        <span className="mx-1 h-5 w-px bg-white/20" />
        <button
          type="button"
          title="撤销 (Ctrl+Z)"
          aria-label="撤销"
          disabled={annotations.length === 0}
          onClick={() => setAnnotations((prev) => prev.slice(0, -1))}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-300 transition hover:bg-white/10 hover:text-white disabled:opacity-30"
        >
          <Glyph name="undo" />
        </button>
        <span className="mx-1 h-5 w-px bg-white/20" />
        <button
          type="button"
          title="取消 (Esc)"
          aria-label="取消"
          onClick={onCancel}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-rose-400 transition hover:bg-rose-500/20"
        >
          <Glyph name="close" />
        </button>
        <button
          type="button"
          title="完成并作为图片发送 (Enter)"
          aria-label="完成"
          disabled={!current || current.width < MIN_SIZE || current.height < MIN_SIZE}
          onClick={commit}
          className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500 text-white transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-30"
        >
          <Glyph name="check" />
        </button>
      </div>
    </div>
  );
}

export function useScreenCapture(onCapture: (file: File) => void) {
  const [frame, setFrame] = useState<Frame | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const onCaptureRef = useRef(onCapture);
  onCaptureRef.current = onCapture;
  const busyRef = useRef(false);

  const start = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setError("当前环境不支持屏幕截图，请改用添加图片");
      busyRef.current = false;
      return;
    }
    setBusy(true);
    setError(null);
    let stream: MediaStream | null = null;
    let video: HTMLVideoElement | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      const element = document.createElement("video");
      video = element;
      element.muted = true;
      element.playsInline = true;
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error("读取屏幕画面超时")), 10_000);
        element.onloadedmetadata = () => resolve();
        element.onerror = () => reject(new Error("读取屏幕画面失败"));
        element.srcObject = stream;
      });
      if (element.videoWidth < 1 || element.videoHeight < 1) throw new Error("屏幕画面尺寸无效");
      await element.play();
      // 确保已渲染出第一帧再拷贝到画布；部分环境 play() 后会先返回空帧，
      // 直接 drawImage 会导致截图全黑/透明。
      if (typeof element.requestVideoFrameCallback === "function") {
        await Promise.race([
          new Promise<void>((resolve) => element.requestVideoFrameCallback(() => resolve())),
          new Promise<void>((resolve) => setTimeout(resolve, 500)),
        ]);
      } else {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
      const source = document.createElement("canvas");
      source.width = element.videoWidth;
      source.height = element.videoHeight;
      const ctx = source.getContext("2d");
      if (!ctx) throw new Error("浏览器无法创建画布");
      ctx.drawImage(element, 0, 0, source.width, source.height);
      setFrame({
        source,
        display: fitToViewport(source.width, source.height),
      });
    } catch (cause) {
      if (cause instanceof DOMException && (cause.name === "NotAllowedError" || cause.name === "AbortError")) return;
      setError(cause instanceof Error ? cause.message : "截图失败");
    } finally {
      if (timer) clearTimeout(timer);
      if (video) video.srcObject = null;
      stream?.getTracks().forEach((track) => track.stop());
      busyRef.current = false;
      setBusy(false);
    }
  }, []);

  const overlay = (
    <>
      {frame
        ? createPortal(
            <CaptureOverlay
              frame={frame}
              onCancel={() => setFrame(null)}
              onConfirm={(file) => {
                setFrame(null);
                onCaptureRef.current(file);
              }}
            />,
            document.body,
          )
        : null}
      {error
        ? createPortal(
            <button
              type="button"
              onClick={() => setError(null)}
              className="fixed left-1/2 top-6 z-[10001] -translate-x-1/2 rounded-lg bg-rose-600 px-4 py-2 text-[13px] text-white shadow-lg"
            >
              {error}
            </button>,
            document.body,
          )
        : null}
    </>
  );

  return { start, busy, overlay, reportError: setError };
}
