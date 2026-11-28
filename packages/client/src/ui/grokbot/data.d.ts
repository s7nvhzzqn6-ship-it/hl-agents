/** 上游 JS 素材模块的最小类型声明；实现保持原文件不动，便于和上游同步。 */

export interface GrokShape {
  faceX: number;
  faceY: number;
  faceScaleX: number;
  faceScaleY: number;
  eyeScale: number;
  squashOnTurn: boolean;
  radius: string;
  aspectX: number;
  aspectY: number;
}

export const TB_EXPRESSIONS: unknown[];
export const TB_SHAPES: Record<string, GrokShape>;
