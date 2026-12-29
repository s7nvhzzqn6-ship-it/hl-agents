import type { ReactNode } from "react";
import { cn } from "../kit/utils.ts";

/** 页面内容布局模板：统一最大宽度、padding、滚动容器。 */
export function PageLayout({
  header,
  children,
  variant = "default",
  className,
  bodyClassName,
  scroll = true,
}: {
  header?: ReactNode;
  children: ReactNode;
  variant?: "default" | "wide" | "settings" | "fullscreen" | "chat" | "split";
  className?: string;
  bodyClassName?: string;
  scroll?: boolean;
}) {
  const container = {
    default: "mx-auto w-full max-w-[1080px] px-4 py-5 sm:px-6",
    wide: "mx-auto w-full max-w-[1440px] px-4 py-5 sm:px-6",
    settings: "mx-auto w-full max-w-[900px] px-4 py-5 sm:px-6",
    fullscreen: "h-full w-full",
    chat: "flex h-full min-h-0 w-full flex-col",
    split: "flex h-full min-h-0 w-full",
  }[variant];
  const shouldScroll = scroll && variant !== "chat" && variant !== "split" && variant !== "fullscreen";
  return (
    <div className={cn("flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden", className)}>
      {header}
      {shouldScroll ? (
        <div data-page-scroll className={cn("thin-scroll min-h-0 flex-1 overflow-y-auto", bodyClassName)}>
          <div className={container}>{children}</div>
        </div>
      ) : (
        <div className={cn("min-h-0 flex-1", variant === "fullscreen" || variant === "chat" || variant === "split" ? "overflow-hidden" : "", bodyClassName)}>
          <div className={container}>{children}</div>
        </div>
      )}
    </div>
  );
}
