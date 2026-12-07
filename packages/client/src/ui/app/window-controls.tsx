import { useEffect, useState } from "react";
import { desktopBridge } from "../desktop-bridge.ts";

export {
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_KEY,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  clampSidebarWidth,
  readSidebarWidth,
} from "./sidebar-width.ts";

/** 无边框窗口的自绘控制；浏览器里不渲染。 */
export function WindowControls() {
  const controls = desktopBridge()?.windowControls;
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    let active = true;
    void controls?.isMaximized?.()
      .then((value) => { if (active) setMaximized(value); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [controls]);
  if (!controls) return null;
  const cls =
    "flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-900";
  return (
    <div className="desktop-no-drag flex items-center gap-0.5">
      <button type="button" aria-label="最小化窗口" title="最小化" onClick={controls.minimize} className={cls}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          <path d="M5 12h14" />
        </svg>
      </button>
      <button
        type="button"
        aria-label={maximized ? "还原窗口" : "最大化窗口"}
        title={maximized ? "还原" : "最大化"}
        onClick={() => { controls.maximize?.(); setMaximized((value) => !value); }}
        className={cls}
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          {maximized ? (
            <>
              <rect x="7" y="7" width="10" height="10" rx="1" />
              <path d="M5 17V5h12" />
            </>
          ) : (
            <rect x="5" y="5" width="14" height="14" rx="1" />
          )}
        </svg>
      </button>
      <button type="button" aria-label="关闭窗口" title="关闭" onClick={controls.close} className={cls}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </div>
  );
}
