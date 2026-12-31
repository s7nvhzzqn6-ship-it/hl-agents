import { useEffect, useState } from "react";

/** 移动端判定：窄屏，或横屏触屏设备（pointer: coarse 且视口高度较小）。与 Tailwind `mobile:` 变体保持一致。 */
export const MOBILE_MEDIA_QUERY =
  "(max-width: 767px), (pointer: coarse) and (max-height: 500px)";

/** 订阅移动端媒体查询；SSR/测试环境（无 matchMedia）安全退化为 false。 */
export function useIsMobile(): boolean {
  const [matches, setMatches] = useState(() => isMobileViewport());

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(MOBILE_MEDIA_QUERY);
    const onChange = (): void => setMatches(media.matches);
    onChange();
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    }
    media.addListener(onChange);
    return () => media.removeListener(onChange);
  }, []);

  return matches;
}

/** 非 Hook 版本的移动端判定，供工具函数/事件处理器使用。 */
export function isMobileViewport(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(MOBILE_MEDIA_QUERY).matches;
}
