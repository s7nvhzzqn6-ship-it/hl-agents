/**
 * 品牌标识：一个抽象的「节点连接」图形标记 + 字标。
 *
 * 图形语义：三个节点由一条路径串起，呼应「多 Bot 协作、统一编排」的产品定位。
 * 全部使用 currentColor / var(--accent)，随主题与强调色变化，无需按主题分支。
 */
import type { CSSProperties } from "react";

export function BrandMark({
  size = 28,
  className = "",
  style,
}: {
  size?: number;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className={className}
      style={style}
    >
      <rect width="32" height="32" rx="9" fill="var(--accent)" />
      <path
        d="M10 22 L16 10 L22 22"
        stroke="var(--accent-text)"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M12.4 17.2 H19.6"
        stroke="var(--accent-text)"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
      <circle cx="16" cy="10" r="2.1" fill="var(--accent-text)" />
      <circle cx="10" cy="22" r="2.1" fill="var(--accent-text)" />
      <circle cx="22" cy="22" r="2.1" fill="var(--accent-text)" />
    </svg>
  );
}

export function BrandWordmark({
  size = 28,
  className = "",
  style,
}: {
  size?: number;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <span
      className={"inline-flex items-center gap-2 " + className}
      style={style}
    >
      <BrandMark size={size} />
      <span className="font-semibold tracking-tight" style={{ fontSize: Math.round(size * 0.54) }}>
        hl
      </span>
    </span>
  );
}
