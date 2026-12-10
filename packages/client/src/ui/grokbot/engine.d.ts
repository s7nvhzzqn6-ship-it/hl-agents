/** 上游 JS 渲染模块的最小类型声明；实现保持原文件不动。 */

import type { GrokShape } from "./data.js";

export interface BotInstance {
  svg: SVGSVGElement;
  state: string;
  size: number;
}

export interface BotRunner {
  stop(): void;
  pause(): void;
  resume(): void;
  step?(time?: number): void;
  repaintStatic?: (() => void) | null;
}

export function createBot(options: {
  shape: GrokShape;
  expressions?: unknown[];
  bodyFill: string;
  eyeFill: string;
  size: number;
}): BotInstance;

export function runBot(
  instance: BotInstance,
  options?: {
    reduced?: boolean;
    transitionMs?: number;
    /** 最小绘制间隔（毫秒）；不传则每次 rAF 都绘制 */
    frameMs?: number;
    raf?: (cb: (time: number) => void) => number;
    cancelRaf?: (id: number) => void;
  },
): BotRunner;

export function setBotState(instance: BotInstance, state: string): void;
export function setBotInk(instance: BotInstance, bodyFill: string, eyeFill: string): void;
