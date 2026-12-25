import { useCallback, useEffect, useRef, useState } from "react";

export interface SidePanelWidthOptions {
  /** ratio 按可用宽度比例持久化；pixel 按固定像素持久化 */
  mode: "ratio" | "pixel";
  storageKey: string;
  legacyStorageKey?: string;
  defaultRatio: number;
  minWidth: number;
  minChatWidth: number;
  reservedWidth: number;
}

const MIN_RATIO = 0.15;
const MAX_RATIO = 0.85;

function availableWidth(config: SidePanelWidthOptions, reserved: number): number {
  return Math.max(config.minWidth + config.minChatWidth, window.innerWidth - reserved);
}

function maxWidthOf(config: SidePanelWidthOptions, reserved: number): number {
  return Math.max(config.minWidth, availableWidth(config, reserved) - config.minChatWidth);
}

function clampWidth(config: SidePanelWidthOptions, value: number, reserved: number): number {
  return Math.max(config.minWidth, Math.min(value, maxWidthOf(config, reserved)));
}

function clampRatio(ratio: number): number {
  return Math.max(MIN_RATIO, Math.min(MAX_RATIO, ratio));
}

function defaultWidthOf(config: SidePanelWidthOptions, reserved: number): number {
  return clampWidth(config, Math.round((window.innerWidth - reserved) * config.defaultRatio), reserved);
}

function readRatio(config: SidePanelWidthOptions): number {
  try {
    const raw = localStorage.getItem(config.storageKey);
    if (raw) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) return clampRatio(parsed);
    }
    if (config.legacyStorageKey) {
      const legacy = localStorage.getItem(config.legacyStorageKey);
      if (legacy) {
        const parsed = Number(legacy);
        if (Number.isFinite(parsed) && parsed > 0) {
          return clampRatio(parsed / Math.max(1, window.innerWidth - config.reservedWidth));
        }
      }
    }
  } catch {
    // 存储不可用时回退默认比例
  }
  return config.defaultRatio;
}

function readPixelWidth(config: SidePanelWidthOptions): number {
  try {
    const raw = localStorage.getItem(config.storageKey);
    if (!raw) return defaultWidthOf(config, config.reservedWidth);
    const parsed = Number(raw);
    return Number.isFinite(parsed)
      ? clampWidth(config, parsed, config.reservedWidth)
      : defaultWidthOf(config, config.reservedWidth);
  } catch {
    return defaultWidthOf(config, config.reservedWidth);
  }
}

function widthFromRatio(config: SidePanelWidthOptions, ratio: number, reserved: number): number {
  return clampWidth(config, Math.round(availableWidth(config, reserved) * ratio), reserved);
}

function persist(config: SidePanelWidthOptions, width: number, reserved: number, ratioRef: { current: number }): void {
  try {
    if (config.mode === "pixel") {
      localStorage.setItem(config.storageKey, String(width));
      return;
    }
    const ratio = clampRatio(width / availableWidth(config, reserved));
    ratioRef.current = ratio;
    localStorage.setItem(config.storageKey, String(ratio));
  } catch {
    // 存储不可用时只在本次会话生效
  }
}

/**
 * 右侧可拖拽面板宽度：统一 ArtifactPanel / WorkspacePanel / BrowserPanel 的
 * 可用宽度计算、拖拽监听、比例/像素持久化与窗口尺寸变化处理。
 */
export function useSidePanelWidth(options: SidePanelWidthOptions) {
  const configRef = useRef(options);
  configRef.current = options;
  const reservedRef = useRef(options.reservedWidth);
  reservedRef.current = options.reservedWidth;
  const ratioRef = useRef(options.mode === "ratio" ? readRatio(options) : options.defaultRatio);
  const [width, setWidth] = useState<number>(() =>
    options.mode === "ratio"
      ? widthFromRatio(options, readRatio(options), options.reservedWidth)
      : readPixelWidth(options),
  );
  const [resizing, setResizing] = useState(false);
  const widthRef = useRef(width);
  widthRef.current = width;
  const activeCleanupRef = useRef<(() => void) | null>(null);

  const applyWidth = useCallback((value: number) => {
    widthRef.current = value;
    setWidth(value);
  }, []);

  useEffect(() => {
    const onResize = (): void => {
      const config = configRef.current;
      applyWidth(
        config.mode === "ratio"
          ? widthFromRatio(config, ratioRef.current, reservedRef.current)
          : clampWidth(config, widthRef.current, reservedRef.current),
      );
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [applyWidth]);

  useEffect(() => {
    applyWidth(
      options.mode === "ratio"
        ? widthFromRatio(options, ratioRef.current, options.reservedWidth)
        : clampWidth(options, widthRef.current, options.reservedWidth),
    );
  }, [applyWidth, options.mode, options.reservedWidth]);

  useEffect(() => () => activeCleanupRef.current?.(), []);

  const startResize = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const config = configRef.current;
    const startX = event.clientX;
    const startWidth = widthRef.current;
    let next = startWidth;
    setResizing(true);
    const onMove = (moveEvent: PointerEvent): void => {
      next = clampWidth(config, startWidth - (moveEvent.clientX - startX), reservedRef.current);
      widthRef.current = next;
      setWidth(next);
    };
    const cleanup = (): void => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.style.userSelect = "";
      activeCleanupRef.current = null;
    };
    const onUp = (): void => {
      cleanup();
      setResizing(false);
      persist(config, next, reservedRef.current, ratioRef);
    };
    activeCleanupRef.current = cleanup;
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }, []);

  const nudgeWidth = useCallback(
    (delta: number, persistNow = true): void => {
      const config = configRef.current;
      const next = clampWidth(config, widthRef.current + delta, reservedRef.current);
      applyWidth(next);
      if (persistNow) persist(config, next, reservedRef.current, ratioRef);
    },
    [applyWidth],
  );

  const resetWidth = useCallback((): void => {
    const config = configRef.current;
    const next =
      config.mode === "ratio"
        ? widthFromRatio(config, config.defaultRatio, reservedRef.current)
        : defaultWidthOf(config, reservedRef.current);
    ratioRef.current = config.mode === "ratio" ? config.defaultRatio : ratioRef.current;
    applyWidth(next);
    persist(config, next, reservedRef.current, ratioRef);
  }, [applyWidth]);

  return {
    width,
    resizing,
    startResize,
    nudgeWidth,
    resetWidth,
    minWidth: options.minWidth,
    maxWidth: maxWidthOf(options, options.reservedWidth),
  };
}
