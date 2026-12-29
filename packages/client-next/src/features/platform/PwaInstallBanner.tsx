import { useState } from "react";
import { Button } from "../../ui/kit/index.ts";
import { isIOSAlternativeBrowser, isIOSDevice, isStandaloneMode } from "./pwa.ts";
import { useInstallPrompt } from "./PwaBridge.tsx";

const DISMISS_KEY = "hl.pwa.installHint.dismissed";

function initialVisible(): boolean {
  try {
    return isIOSDevice() && !isStandaloneMode() && localStorage.getItem(DISMISS_KEY) !== "1";
  } catch {
    return false;
  }
}

/**
 * 添加到主屏幕引导：
 * - iOS Safari / 替代浏览器：显示一次安装步骤说明（可关闭）；
 * - 支持 `beforeinstallprompt` 的浏览器：提供"安装"按钮主动触发安装提示。
 */
export function PwaInstallBanner(): React.JSX.Element | null {
  const [iosVisible, setIosVisible] = useState(initialVisible);
  const install = useInstallPrompt();

  const dismiss = (): void => {
    setIosVisible(false);
    try {
      localStorage.setItem(DISMISS_KEY, "1");
    } catch {
      // 忽略隐私模式写入失败
    }
  };

  if (iosVisible) {
    const otherBrowser = isIOSAlternativeBrowser();
    return (
      <div className="flex items-center gap-2 border-b border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2 text-[12px] leading-5 text-[var(--text-2)]">
        <span className="min-w-0 flex-1">
          {otherBrowser
            ? "当前浏览器无法添加到主屏幕：请用 Safari 打开本地址 → 点底部「分享」→「添加到主屏幕」，之后从主屏幕图标打开可全屏使用并接收锁屏通知。"
            : "添加到主屏幕：点 Safari 底部「分享」→「添加到主屏幕」，之后从主屏幕图标打开可全屏使用并接收锁屏通知。"}
        </span>
        <Button variant="ghost" size="xs" className="shrink-0" onClick={dismiss}>
          知道了
        </Button>
      </div>
    );
  }

  if (install.available) {
    return (
      <div className="flex items-center gap-2 border-b border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2 text-[12px] leading-5 text-[var(--text-2)]">
        <span className="min-w-0 flex-1">安装到主屏幕，全屏使用并接收后台通知。</span>
        <Button variant="primary" size="xs" className="shrink-0" onClick={() => void install.promptInstall()}>
          安装
        </Button>
      </div>
    );
  }

  return null;
}
