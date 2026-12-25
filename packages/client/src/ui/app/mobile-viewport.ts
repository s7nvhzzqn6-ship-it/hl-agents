import { useEffect } from "react";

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
        root.style.setProperty("--app-vv-height", `${Math.round(vv.height)}px`);
        root.style.setProperty("--app-vv-top", `${Math.max(0, Math.round(vv.offsetTop))}px`);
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
    apply();
    vv.addEventListener("resize", schedule);
    vv.addEventListener("scroll", schedule);
    document.addEventListener("focusin", schedule);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      vv.removeEventListener("resize", schedule);
      vv.removeEventListener("scroll", schedule);
      document.removeEventListener("focusin", schedule);
      document.removeEventListener("focusout", onFocusOut);
      root.classList.remove("keyboard-open");
      root.style.removeProperty("--app-vv-height");
      root.style.removeProperty("--app-vv-top");
    };
  }, []);
}
