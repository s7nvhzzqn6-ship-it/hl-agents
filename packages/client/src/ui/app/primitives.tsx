/**
 * 通用 UI 基础件：给整屏能力页 / 弹窗 / 面板提供一致的页头、工具栏、卡片、状态徽标与骨架屏。
 *
 * 全部基于语义 token（var(--surface-*) / var(--text-*) / var(--hairline) / var(--accent)），
 * 深浅主题自动适配，组件本身不含主题分支。
 */
import type { ReactNode } from "react";
import { XIcon } from "../icons.tsx";

/** 整屏能力页标准页头：图标 + 标题/副标题 + 可选页签 + 动作区 + 右上角关闭 X。 */
export function PageHeader({
  icon,
  title,
  subtitle,
  badges,
  tabs,
  actions,
  onClose,
  closeLabel,
  maxWidth = "max-w-6xl",
  children,
}: {
  icon?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  badges?: ReactNode;
  tabs?: Array<{
    key: string;
    label: ReactNode;
    active: boolean;
    onClick: () => void;
    /** 传 "tab" 时使用 ARIA tab；默认保持普通 button 语义 */
    role?: "tab";
    testId?: string;
  }>;
  actions?: ReactNode;
  onClose?: () => void;
  closeLabel?: string;
  maxWidth?: string;
  /** 页头内的附加行（例如筛选条） */
  children?: ReactNode;
}) {
  return (
    <header className="shrink-0 border-b border-[var(--hairline)] bg-[var(--surface-1)]">
      <div className={`mx-auto flex w-full ${maxWidth} flex-col gap-2 px-3 py-3 sm:px-6 sm:py-4`}>
        <div className="flex items-center gap-2.5">
          {icon ? (
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-[var(--surface-2)] text-[var(--text-2)]">
              {icon}
            </span>
          ) : null}
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <h1 className="truncate text-[17px] font-semibold tracking-tight text-[var(--text-1)] sm:text-[18px]">
                {title}
              </h1>
              {badges}
            </div>
            {subtitle ? (
              <p className="mt-0.5 truncate text-[11.5px] text-[var(--text-3)] sm:text-[12px]">{subtitle}</p>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center justify-end gap-1">
            {actions}
            {onClose ? (
              <button
                type="button"
                onClick={onClose}
                aria-label={closeLabel ?? (typeof title === "string" ? `关闭 ${title}` : "关闭")}
                title="关闭"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--text-3)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
              >
                <XIcon size={15} />
              </button>
            ) : null}
          </div>
        </div>
        {tabs && tabs.length > 0 ? (
          <div
            className="no-scrollbar flex max-w-full items-center gap-0.5 self-start overflow-x-auto rounded-lg bg-[var(--surface-2)] p-0.5"
            role={tabs.some((tab) => tab.role === "tab") ? "tablist" : undefined}
          >
            {tabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                role={tab.role}
                aria-selected={tab.role === "tab" ? tab.active : undefined}
                aria-pressed={tab.role === "tab" ? undefined : tab.active}
                data-testid={tab.testId}
                onClick={tab.onClick}
                className={
                  "shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-[12px] transition " +
                  (tab.active
                    ? "bg-[var(--surface-1)] font-medium text-[var(--text-1)] shadow-sm"
                    : "text-[var(--text-3)] hover:text-[var(--text-1)]")
                }
              >
                {tab.label}
              </button>
            ))}
          </div>
        ) : null}
        {children}
      </div>
    </header>
  );
}

/** 工具栏：一排筛选/搜索/操作控件，与内容区之间保持统一间距。 */
export function Toolbar({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <div className={"flex flex-wrap items-center gap-2 " + className} role="toolbar">
      {children}
    </div>
  );
}

/** 可复用卡片容器：统一的边框、圆角与表面色。 */
export function SectionCard({
  children,
  className = "",
  padded = true,
}: {
  children: ReactNode;
  className?: string;
  padded?: boolean;
}) {
  return (
    <section
      className={
        "rounded-[var(--radius-lg)] border border-[var(--hairline)] bg-[var(--surface-1)] " +
        (padded ? "p-4 " : "") +
        className
      }
    >
      {children}
    </section>
  );
}

/** 状态徽标：tone 语义化，颜色走 token，深浅主题一致。 */
export function StatusBadge({
  tone = "neutral",
  children,
  className = "",
}: {
  tone?: "neutral" | "success" | "warning" | "danger" | "accent";
  children: ReactNode;
  className?: string;
}) {
  const styles: Record<typeof tone, string> = {
    neutral: "border-[var(--hairline)] text-[var(--text-2)] bg-[var(--surface-2)]",
    success: "border-[color-mix(in_srgb,var(--success)_30%,transparent)] text-[var(--success)] bg-[color-mix(in_srgb,var(--success)_10%,transparent)]",
    warning: "border-[color-mix(in_srgb,var(--warning)_30%,transparent)] text-[var(--warning)] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)]",
    danger: "border-[color-mix(in_srgb,var(--danger)_30%,transparent)] text-[var(--danger)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)]",
    accent: "border-[color-mix(in_srgb,var(--accent)_30%,transparent)] text-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_10%,transparent)]",
  };
  return (
    <span
      className={
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[var(--type-xs)] font-medium leading-4 " +
        styles[tone] +
        " " +
        className
      }
    >
      {children}
    </span>
  );
}

/** 骨架屏：替换简单的 PageLoading，减少加载时的视觉跳动。 */
export function Skeleton({
  className = "",
  rows = 0,
}: {
  className?: string;
  /** >0 时渲染多行文本骨架，否则渲染单个块 */
  rows?: number;
}) {
  const shimmer = "animate-pulse bg-[var(--surface-3)]";
  if (rows > 0) {
    return (
      <div className={"space-y-2 " + className} aria-hidden="true">
        {Array.from({ length: rows }, (_, i) => (
          <div
            key={i}
            className={shimmer + " h-3 rounded-[var(--radius-sm)]"}
            style={{ width: i === rows - 1 ? "62%" : "100%" }}
          />
        ))}
      </div>
    );
  }
  return <div className={shimmer + " rounded-[var(--radius-md)] " + className} aria-hidden="true" />;
}
