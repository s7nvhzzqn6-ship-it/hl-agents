import { useEffect } from "react";

function readPageZoom(): number {
  try {
    const raw = window.getComputedStyle(document.body).zoom;
    const zoom = Number(raw);
    return Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  } catch {
    return 1;
  }
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = (target as HTMLInputElement).type;
    return !["button", "checkbox", "file", "hidden", "image", "radio", "range", "reset", "submit"].includes(type);
  }
  return false;
}

/**
 * iPhone Safari / 主屏 PWA 里软键盘只缩小 visual viewport，不改变 layout viewport。
 * 键盘弹起时把根容器钉在可见区域（html.keyboard-open + CSS 变量），收起后恢复 100dvh。
 */
export function useMobileViewportKeyboard(): void {
  useEffect(() => {
    const vv = typeof window === "undefined" ? null : window.visualViewport;
    if (!vv) return;
    const root = document.documentElement;
    let frame = 0;
    const apply = (): void => {
      const focused = document.activeElement;
      const keyboardOpen =
        isEditableElement(focused) && vv.height > 0 && vv.height < window.innerHeight - 120;
      if (keyboardOpen) {
        // iOS 弹出键盘时会尝试滚动整个页面把输入框露出来，会把固定壳一起顶出屏幕；
        // 壳已经按可视高度贴好，这里把页面滚动复位，避免顶栏被顶到屏幕外。
        if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0);
        // 浏览器端界面字号用 body zoom 兜底：CSS 变量需反算 zoom，才能让缩放后的壳贴合 visualViewport。
        const zoom = readPageZoom();
        const visibleHeight = vv.height / zoom;
        const visibleTop = Math.max(0, vv.offsetTop) / zoom;
        root.style.setProperty("--app-vv-height", `${Math.round(visibleHeight * 100) / 100}px`);
        root.style.setProperty("--app-vv-top", `${Math.round(visibleTop * 100) / 100}px`);
        root.classList.add("keyboard-open");
      } else {
        root.classList.remove("keyboard-open");
        root.style.removeProperty("--app-vv-height");
        root.style.removeProperty("--app-vv-top");
      }
    };
    const schedule = (): void => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        apply();
      });
    };
    const onFocusOut = (): void => {
      window.setTimeout(schedule, 60);
    };
    // iOS Safari 仍可能响应双指捏合缩放（尤其主屏 PWA 下），拦掉手势缩放避免界面被放大后卡住
    const preventGesture = (event: Event): void => {
      event.preventDefault();
    };
    apply();
    vv.addEventListener("resize", schedule);
    vv.addEventListener("scroll", schedule);
    window.addEventListener("scroll", schedule);
    document.addEventListener("focusin", schedule);
    document.addEventListener("focusout", onFocusOut);
    document.addEventListener("gesturestart", preventGesture, { passive: false });
    document.addEventListener("gesturechange", preventGesture, { passive: false });
    document.addEventListener("gestureend", preventGesture, { passive: false });
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      vv.removeEventListener("resize", schedule);
      vv.removeEventListener("scroll", schedule);
      window.removeEventListener("scroll", schedule);
      document.removeEventListener("focusin", schedule);
      document.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("gesturestart", preventGesture);
      document.removeEventListener("gesturechange", preventGesture);
      document.removeEventListener("gestureend", preventGesture);
      root.classList.remove("keyboard-open");
      root.style.removeProperty("--app-vv-height");
      root.style.removeProperty("--app-vv-top");
    };
  }, []);
}
