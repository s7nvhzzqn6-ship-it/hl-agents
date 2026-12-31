import { useEffect, useState } from "react";
import { CaptureOverlay, type Frame } from "../chat/content/screen-capture.tsx";

export interface ScreenshotOverlayDisplay {
  /** 相对虚拟桌面左上角的 DIP 坐标 */
  x: number;
  y: number;
  width: number;
  height: number;
  dataUrl: string;
}

export interface ScreenshotOverlayFramePayload {
  id: number;
  /** 当前显示器 DIP 尺寸（与覆盖层窗口 innerWidth/innerHeight 一致） */
  width: number;
  height: number;
  displays: ScreenshotOverlayDisplay[];
}

interface ScreenshotOverlayBridge {
  onFrame: (callback: (payload: ScreenshotOverlayFramePayload) => void) => () => void;
  confirm: (payload: { base64: string; name: string; mime: string }) => void;
  cancel: () => void;
  ready?: () => void;
  presented?: () => void;
}

function overlayBridge(): ScreenshotOverlayBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { hlScreenshot?: ScreenshotOverlayBridge }).hlScreenshot;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("截图画面解码失败"));
    image.src = src;
  });
}

async function buildFrame(payload: ScreenshotOverlayFramePayload): Promise<Frame & { id: number }> {
  const vw = Math.max(1, window.innerWidth || payload.width);
  const vh = Math.max(1, window.innerHeight || payload.height);
  const source = document.createElement("canvas");
  const ctx = source.getContext("2d");
  if (!ctx) throw new Error("浏览器无法创建画布");
  const images = await Promise.all(payload.displays.map((display) => loadImage(display.dataUrl)));
  if (images.length === 1) {
    // 单显示器：直接按截图原始物理像素 1:1 建画布，不做任何缩放重采样
    const image = images[0];
    source.width = Math.max(1, image.naturalWidth || image.width);
    source.height = Math.max(1, image.naturalHeight || image.height);
    ctx.drawImage(image, 0, 0, source.width, source.height);
  } else {
    const scale = window.devicePixelRatio || 1;
    source.width = Math.max(1, Math.round(vw * scale));
    source.height = Math.max(1, Math.round(vh * scale));
    const kx = vw / Math.max(1, payload.width);
    const ky = vh / Math.max(1, payload.height);
    images.forEach((image, index) => {
      const display = payload.displays[index];
      if (!display) return;
      ctx.drawImage(
        image,
        display.x * kx * scale,
        display.y * ky * scale,
        display.width * kx * scale,
        display.height * ky * scale,
      );
    });
  }
  return {
    id: payload.id,
    source,
    display: { left: 0, top: 0, width: vw, height: vh },
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

/**
 * 桌面端原生截图覆盖层（Electron 主进程以 `?overlay=screenshot` 打开）：
 * 窗口铺满整个虚拟桌面，直接显示主进程冻结的屏幕画面；
 * 复用网页端同一套框选 / 标注交互，确认后把选区图片回传给主窗口输入框。
 */
export function ScreenshotOverlayApp(): React.JSX.Element | null {
  const [frame, setFrame] = useState<(Frame & { id: number }) | null>(null);

  useEffect(() => {
    const bridge = overlayBridge();
    if (!bridge) return;
    let disposed = false;
    let latest = 0;
    const unsubscribe = bridge.onFrame((payload) => {
      const token = ++latest;
      void buildFrame(payload)
        .then((built) => {
          if (disposed || token !== latest) return;
          setFrame(built);
        })
        .catch((error) => {
          console.error("screenshot overlay frame failed", error);
          bridge.cancel();
        });
    });
    bridge.ready?.();
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, []);

  if (!frame) return null;
  const bridge = overlayBridge();
  return (
    <CaptureOverlay
      key={frame.id}
      frame={frame}
      fullViewport
      onPresented={() => bridge?.presented?.()}
      onCancel={() => {
        bridge?.cancel();
        setFrame(null);
      }}
      onConfirm={(file) => {
        setFrame(null);
        void file
          .arrayBuffer()
          .then((buffer) => {
            bridge?.confirm({
              base64: bytesToBase64(new Uint8Array(buffer)),
              name: file.name,
              mime: file.type || "image/png",
            });
          })
          .catch((error) => {
            console.error("screenshot overlay confirm failed", error);
            bridge?.cancel();
          });
      }}
    />
  );
}
