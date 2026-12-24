/**
 * GrokBot 头像：身份由颜色和体形表达，状态由动作表达。
 *
 * 渲染层来自 dsh-grok-buddy（BSD-3-Clause，见同目录 LICENSE），
 * 这里只保留纯 SVG/动画部分，自己负责 React 生命周期与暂停策略。
 */

import { memo, useEffect, useRef } from "react";
import { BOT_AVATAR_COLORS, type BotAvatarStyle } from "@hl/contracts";
import { AVATAR_SHAPES } from "./avatar-shapes.ts";
import { TB_EXPRESSIONS } from "./grokbot/data.js";
import { createBot, runBot, setBotInk, setBotState } from "./grokbot/engine.js";

export type GrokPhase = "idle" | "thinking" | "working" | "waiting" | "done" | "blocked";

const PHASE_MOTION: Record<GrokPhase, string> = {
  idle: "rest",
  thinking: "tri-dot",
  working: "spin",
  waiting: "half-lidded",
  done: "orbit",
  blocked: "bang",
};

const PHASE_LABEL: Record<GrokPhase, string> = {
  idle: "待命",
  thinking: "思考中",
  working: "正在处理",
  waiting: "等待确认",
  done: "刚完成",
  blocked: "已阻止",
};

/** 8 个官方身份色与对应体形；顺序固定，改顺序会让已有 Bot 换脸。 */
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
const DONE_TTL_MS = 5 * 60_000;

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

/** 手机 / 触屏：头像动画降到约 10fps，减少持续 SVG 属性变更对滚动的干扰 */
function isLowPowerScreen(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(max-width: 768px), (pointer: coarse)").matches
  );
}

interface AvatarRunner {
  stop(): void;
  pause(): void;
  resume(): void;
  step?(time?: number): void;
  repaintStatic?: (() => void) | null;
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
  phase?: GrokPhase;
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
  const instanceRef = useRef<ReturnType<typeof createBot> | null>(null);
  const runnerRef = useRef<AvatarRunner | null>(null);
  const resolvedPhase: GrokPhase = phase ?? (working ? "working" : "idle");
  const phaseRef = useRef(resolvedPhase);
  phaseRef.current = resolvedPhase;

  const fallback = identityOf(seed || name);
  const shape =
    (avatar ? AVATAR_SHAPES[avatar.shape] : undefined) ??
    AVATAR_SHAPES[fallback.shape] ??
    AVATAR_SHAPES.blob;
  const ink =
    colorOverride && /^#[0-9a-fA-F]{6}$/.test(colorOverride)
      ? colorOverride
      : avatar?.color && (BOT_AVATAR_COLORS as readonly string[]).includes(avatar.color)
        ? avatar.color
        : fallback.ink;
  const motion = PHASE_MOTION[resolvedPhase];
  const dimmed = muted ?? (animated && resolvedPhase === "idle");

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const instance = createBot({
      shape,
      expressions: TB_EXPRESSIONS,
      bodyFill: ink,
      eyeFill: EYE_FILL,
      size,
    });
    setBotState(instance, PHASE_MOTION[phaseRef.current]);
    host.replaceChildren(instance.svg);
    instanceRef.current = instance;

    const runner = runBot(instance, {
      reduced: !animated || prefersReducedMotion(),
      // 侧栏/顶栏同时有多个头像：限制到约 30fps，避免持续 60fps 修改 SVG 拖慢长对话
      frameMs: isLowPowerScreen() ? 100 : 33,
    }) as unknown as AvatarRunner;
    runnerRef.current = runner;

    let observer: IntersectionObserver | null = null;
    let onVisibility: (() => void) | null = null;
    if (animated && !prefersReducedMotion()) {
      if (typeof IntersectionObserver === "function") {
        observer = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (entry.isIntersecting) runner.resume();
              else runner.pause();
            }
          },
          { threshold: 0.01 },
        );
        observer.observe(host);
      }
      onVisibility = () => {
        if (document.visibilityState === "visible") runner.resume();
        else runner.pause();
      };
      document.addEventListener("visibilitychange", onVisibility);
    }

    return () => {
      observer?.disconnect();
      if (onVisibility) document.removeEventListener("visibilitychange", onVisibility);
      runner.stop();
      host.replaceChildren();
      runnerRef.current = null;
      instanceRef.current = null;
    };
  }, [animated, ink, shape, size]);

  useEffect(() => {
    const instance = instanceRef.current;
    if (!instance) return;
    setBotState(instance, motion);
    runnerRef.current?.repaintStatic?.();
  }, [motion]);

  useEffect(() => {
    const instance = instanceRef.current;
    if (instance) setBotInk(instance, ink, EYE_FILL);
  }, [ink]);

  return (
    <span
      ref={hostRef}
      role="img"
      aria-label={`${name} 头像，${PHASE_LABEL[resolvedPhase]}`}
      data-phase={resolvedPhase}
      data-animated={animated ? "true" : "false"}
      className={"grok-avatar " + className}
      style={{
        width: size,
        height: size,
        opacity: dimmed ? 0.72 : 1,
        transition: "opacity 180ms ease",
      }}
    />
  );
});

export { DONE_TTL_MS, PHASE_LABEL as GROK_PHASE_LABEL };
