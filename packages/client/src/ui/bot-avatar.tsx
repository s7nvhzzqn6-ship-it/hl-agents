/**
 * Bot 身份头像：声明式 SVG + CSS 动画。
 *
 * 身份由颜色和体形表达，状态由 data-phase 对应的 CSS 动画表达；
 * 不再通过命令式 JS 定时改 SVG 属性，也不依赖任何第三方渲染模块。
 */
import { memo, useEffect, useRef } from "react";
import { BOT_AVATAR_COLORS, type BotAvatarStyle } from "@hl/contracts";
import { AVATAR_SHAPES } from "./avatar-shapes.ts";

export type BotAvatarPhase = "idle" | "thinking" | "working" | "waiting" | "done" | "blocked";

const PHASE_LABEL: Record<BotAvatarPhase, string> = {
  idle: "待命",
  thinking: "思考中",
  working: "正在处理",
  waiting: "等待确认",
  done: "刚完成",
  blocked: "已阻止",
};

/** 14 个官方身份色与对应体形；顺序固定，改顺序会让已有 Bot 换脸。 */
const IDENTITIES = [
  { shape: "blob", ink: "#1084FE" },
  { shape: "hex", ink: "#6D5EF6" },
  { shape: "cloud", ink: "#FFB000" },
  { shape: "wedge", ink: "#FF309B" },
  { shape: "pebble", ink: "#FF6700" },
  { shape: "teardrop", ink: "#97683D" },
  { shape: "squircle", ink: "#00BCA6" },
  { shape: "tablet", ink: "#FF263C" },
] as const;

const EYE_FILL = "#fcfcfc";
const PUPIL_FILL = "#111827";
const DONE_TTL_MS = 5 * 60_000;
const VIEWBOX = "14.27 14.27 200 200";
const CENTER = 114.2705;

function hashSeed(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function identityOf(seed: string): (typeof IDENTITIES)[number] {
  // 主 Bot 固定蓝色 blob，其他 Bot 按稳定 id 哈希，重命名不会换脸。
  if (seed === "main") return IDENTITIES[0];
  return IDENTITIES[hashSeed(seed) % IDENTITIES.length];
}

/** 未显式设置头像时的默认身份；设置页用它初始化选择器 */
export function defaultAvatar(seed: string): BotAvatarStyle {
  const identity = identityOf(seed);
  return {
    shape: identity.shape as BotAvatarStyle["shape"],
    color: identity.ink as BotAvatarStyle["color"],
  };
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function isLowPowerScreen(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(max-width: 768px), (pointer: coarse)").matches
  );
}

export const BotAvatar = memo(function BotAvatar({
  name,
  seed,
  avatar,
  phase,
  size = 32,
  working = false,
  animated = false,
  muted,
  className = "",
  colorOverride,
}: {
  name: string;
  /** 稳定身份（Bot id）；不传时退回 name。 */
  seed?: string;
  /** 创建 Bot 时选择的头像；缺省沿用 id 哈希身份 */
  avatar?: BotAvatarStyle;
  phase?: BotAvatarPhase;
  size?: number;
  working?: boolean;
  animated?: boolean;
  /** 默认只在动态空闲态稍微褪色，消息列表里的静态头像保持身份色。 */
  muted?: boolean;
  className?: string;
  /** 自定义身份色（hex），覆盖枚举色与 id 哈希色；用于 Bot ui.color。 */
  colorOverride?: string;
}) {
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const resolvedPhase: BotAvatarPhase = phase ?? (working ? "working" : "idle");
  const fallback = identityOf(seed || name);
  const shapeKey =
    (avatar ? avatar.shape : undefined) ??
    (fallback.shape as BotAvatarStyle["shape"]);
  const shape = AVATAR_SHAPES[shapeKey] ?? AVATAR_SHAPES.blob;
  const ink =
    colorOverride && /^#[0-9a-fA-F]{6}$/.test(colorOverride)
      ? colorOverride
      : avatar?.color && (BOT_AVATAR_COLORS as readonly string[]).includes(avatar.color)
        ? avatar.color
        : fallback.ink;
  const dimmed = muted ?? (animated && resolvedPhase === "idle");

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !animated || prefersReducedMotion()) return;
    if (typeof IntersectionObserver !== "function") return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          host.dataset.paused = entry.isIntersecting ? "false" : "true";
        }
      },
      { threshold: 0.01 },
    );
    observer.observe(host);
    const onVisibility = (): void => {
      if (document.visibilityState !== "visible") host.dataset.paused = "true";
      else host.dataset.paused = host.getBoundingClientRect().height > 0 ? "false" : "true";
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [animated, size]);

  const eyeSpacing = Math.max(16, 28 * shape.faceScaleX);
  const eyeY = CENTER + (shape.faceY - 48) * 0.35;
  const eyeRx = Math.max(8, 12 * shape.faceScaleY);
  const eyeRy = Math.max(10, 17 * shape.faceScaleY);
  const pupilRx = Math.max(3, eyeRx * 0.42);
  const pupilRy = Math.max(4, eyeRy * 0.46);
  const pupilY = eyeY + 1.5;
  const lowPower = isLowPowerScreen();

  return (
    <span
      ref={hostRef}
      role="img"
      aria-label={`${name} 头像，${PHASE_LABEL[resolvedPhase]}`}
      data-phase={resolvedPhase}
      data-animated={animated ? "true" : "false"}
      data-paused="false"
      data-low-power={lowPower ? "true" : "false"}
      className={"bot-avatar " + className}
      style={{
        width: size,
        height: size,
        opacity: dimmed ? 0.72 : 1,
        transition: "opacity 180ms ease",
      }}
    >
      <svg viewBox={VIEWBOX} aria-hidden="true" focusable="false">
        <g className="bot-avatar-body">
          <path d={shape.path} fill={ink} className="bot-avatar-shape" />
        </g>

        <g className="bot-avatar-eyes">
          <g className="bot-avatar-eye" transform={`translate(${CENTER - eyeSpacing} ${eyeY})`}>
            <ellipse rx={eyeRx} ry={eyeRy} fill={EYE_FILL} />
            <ellipse className="bot-avatar-pupil" cy={pupilY - eyeY} rx={pupilRx} ry={pupilRy} fill={PUPIL_FILL} />
            <rect
              className="bot-avatar-lid"
              x={-eyeRx - 1}
              y={-eyeRy - 1}
              width={eyeRx * 2 + 2}
              height={eyeRy * 2 + 2}
              rx={eyeRx}
              fill={ink}
            />
          </g>
          <g className="bot-avatar-eye" transform={`translate(${CENTER + eyeSpacing} ${eyeY})`}>
            <ellipse rx={eyeRx} ry={eyeRy} fill={EYE_FILL} />
            <ellipse className="bot-avatar-pupil" cy={pupilY - eyeY} rx={pupilRx} ry={pupilRy} fill={PUPIL_FILL} />
            <rect
              className="bot-avatar-lid"
              x={-eyeRx - 1}
              y={-eyeRy - 1}
              width={eyeRx * 2 + 2}
              height={eyeRy * 2 + 2}
              rx={eyeRx}
              fill={ink}
            />
          </g>
        </g>

        <g className="bot-avatar-thought" fill={EYE_FILL}>
          <circle cx={CENTER - 28} cy={CENTER - 54} r={6} />
          <circle cx={CENTER} cy={CENTER - 66} r={6} />
          <circle cx={CENTER + 28} cy={CENTER - 54} r={6} />
        </g>

        <g className="bot-avatar-orbit">
          <circle cx={CENTER} cy={CENTER} r={88} fill="none" stroke={ink} strokeOpacity={0.35} strokeWidth={3} strokeDasharray="18 18" />
          <circle cx={CENTER + 88} cy={CENTER} r={7} fill={EYE_FILL} />
        </g>

        <g className="bot-avatar-spin">
          <path
            d={`M ${CENTER + 82} ${CENTER - 20} A 84 84 0 0 1 ${CENTER + 82} ${CENTER + 20}`}
            fill="none"
            stroke={EYE_FILL}
            strokeOpacity={0.85}
            strokeWidth={7}
            strokeLinecap="round"
          />
        </g>

        <g className="bot-avatar-bang">
          <rect x={CENTER - 5} y={CENTER - 88} width={10} height={30} rx={5} fill={EYE_FILL} />
          <circle cx={CENTER} cy={CENTER - 44} r={6} fill={EYE_FILL} />
        </g>
      </svg>
    </span>
  );
});

export { DONE_TTL_MS, PHASE_LABEL as BOT_PHASE_LABEL };
