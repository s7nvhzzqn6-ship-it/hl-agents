import { useEffect, useState } from "react";
import { Copy, Minus, Square, X } from "lucide-react";
import { desktopBridge } from "./desktop-bridge.ts";

/** 无边框桌面窗口的自绘控制按钮（最小化/最大化/关闭）；浏览器中不渲染。 */
export function WindowControls(): React.JSX.Element | null {
  const controls = desktopBridge()?.windowControls;
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    let active = true;
    void controls?.isMaximized?.()
      .then((value) => {
        if (active) setMaximized(value);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [controls]);
  if (!controls) return null;
  const cls =
    "flex h-7 w-8 items-center justify-center rounded-md text-[var(--text-2)] transition hover:bg-[color-mix(in_srgb,var(--text-1)_8%,transparent)] hover:text-[var(--text-1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]";
  return (
    <div className="window-controls desktop-no-drag flex items-center gap-0.5">
      <button
        type="button"
        aria-label="最小化窗口"
        title="最小化"
        onClick={() => controls.minimize?.()}
        className={cls}
      >
        <Minus size={14} />
      </button>
      <button
        type="button"
        aria-label={maximized ? "还原窗口" : "最大化窗口"}
        title={maximized ? "还原" : "最大化"}
        onClick={() => {
          controls.maximize?.();
          setMaximized((value) => !value);
        }}
        className={cls}
      >
        {maximized ? <Copy size={12} /> : <Square size={12} />}
      </button>
      <button
        type="button"
        aria-label="关闭窗口"
        title="关闭"
        onClick={() => controls.close?.()}
        className={cls + " hover:bg-[var(--danger)] hover:text-white"}
      >
        <X size={14} />
      </button>
    </div>
  );
}

/** 登录页/启动页/错误页等无 PageHeader 画面使用：桌面无边框窗口拖动条 + 右上角窗口控制。 */
export function DesktopWindowChrome(): React.JSX.Element | null {
  const controls = desktopBridge()?.windowControls;
  if (!controls) return null;
  return (
    <>
      <div className="desktop-drag fixed inset-x-0 top-0 z-[95] h-9" aria-hidden="true" />
      <div className="desktop-no-drag fixed right-2 top-1 z-[96]">
        <WindowControls />
      </div>
    </>
  );
}
