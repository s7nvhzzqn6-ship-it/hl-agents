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
  variant?: "default" | "wide" | "settings" | "fullscreen" | "chat" | "split" | "fill" | "flush";
  className?: string;
  bodyClassName?: string;
  scroll?: boolean;
}) {
  const container = {
    default: "flex min-h-full w-full flex-col px-3 py-2.5",
    wide: "flex min-h-full w-full flex-col px-3 py-2.5",
    settings: "flex min-h-full w-full flex-col px-3 py-2.5",
    fullscreen: "h-full w-full",
    chat: "flex h-full min-h-0 w-full flex-col",
    split: "flex h-full min-h-0 w-full",
    fill: "flex h-full min-h-0 w-full flex-col px-3 py-2.5",
    flush: "flex h-full min-h-0 w-full flex-col",
  }[variant];
  const shouldScroll =
    scroll &&
    variant !== "chat" &&
    variant !== "split" &&
    variant !== "fullscreen" &&
    variant !== "fill" &&
    variant !== "flush";
  const clipped =
    variant === "fullscreen" ||
    variant === "chat" ||
    variant === "split" ||
    variant === "fill" ||
    variant === "flush";
  return (
    <div className={cn("flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden", className)}>
      {header}
      {shouldScroll ? (
        <div data-page-scroll className={cn("thin-scroll min-h-0 flex-1 overflow-y-auto", bodyClassName)}>
          <div className={container}>{children}</div>
        </div>
      ) : (
        <div className={cn("min-h-0 flex-1", clipped ? "overflow-hidden" : "", bodyClassName)}>
          <div className={container}>{children}</div>
        </div>
      )}
    </div>
  );
}
