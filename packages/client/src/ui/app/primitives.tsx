/**
 * 通用 UI 基础件：给整屏能力页 / 弹窗 / 面板提供一致的页头、工具栏、卡片、状态徽标与骨架屏。
 *
 * 全部基于语义 token（var(--surface-*) / var(--text-*) / var(--hairline) / var(--accent)），
 * 深浅主题自动适配，组件本身不含主题分支。
 */
import type { ReactNode } from "react";

/** 整屏能力页 / 抽屉的标准页头：标题 + 副标题 + 右侧动作区。 */
export function PageHeader({
  title,
  subtitle,
  actions,
  icon,
  className = "",
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <div className={"flex shrink-0 items-start gap-3 " + className}>
      {icon ? (
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-[var(--surface-2)] text-[var(--accent)]">
          {icon}
        </div>
      ) : null}
      <div className="min-w-0 flex-1">
        <h2 className="truncate text-[var(--type-lg)] font-semibold tracking-tight text-[var(--text-1)]">
          {title}
        </h2>
        {subtitle ? (
          <p className="mt-0.5 truncate text-[var(--type-sm)] text-[var(--text-3)]">{subtitle}</p>
        ) : null}
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-1.5">{actions}</div> : null}
    </div>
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
