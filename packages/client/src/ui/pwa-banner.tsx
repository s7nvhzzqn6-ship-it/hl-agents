import { useState } from "react";
import { isIOSAlternativeBrowser, isIOSDevice, isStandaloneMode } from "./app/pwa.ts";

const DISMISS_KEY = "hl.pwa.installHint.dismissed";

/** 仅 iPhone Safari 标签页显示一次：引导添加到主屏幕，安装后不再出现。 */
export function PwaInstallBanner() {
  const [visible, setVisible] = useState(() => {
    try {
      return isIOSDevice() && !isStandaloneMode() && localStorage.getItem(DISMISS_KEY) !== "1";
    } catch {
      return false;
    }
  });
  if (!visible) return null;
  const otherBrowser = isIOSAlternativeBrowser();
  return (
    <div className="flex items-center gap-2 border-b border-black/[0.06] bg-[var(--surface-2)] px-3 py-2 text-[12px] leading-5 text-zinc-600">
      <span className="min-w-0 flex-1">
        {otherBrowser
          ? "当前浏览器无法添加到主屏幕：请用 Safari 打开本地址 → 点底部「分享」→「添加到主屏幕」，之后从主屏幕图标打开可全屏使用并接收锁屏通知。"
          : "添加到主屏幕：点 Safari 底部「分享」→「添加到主屏幕」，之后从主屏幕图标打开可全屏使用并接收锁屏通知。"}
      </span>
      <button
        type="button"
        onClick={() => {
          setVisible(false);
          try {
            localStorage.setItem(DISMISS_KEY, "1");
          } catch {
            // 忽略隐私模式写入失败
          }
        }}
        className="shrink-0 rounded-md px-2 py-0.5 text-[12px] text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
      >
        知道了
      </button>
    </div>
  );
}
