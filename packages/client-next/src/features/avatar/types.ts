/** 桌面虚拟形象「悦悦」的状态与引擎契约（占位实现可后续替换为真 2.5D 立绘）。 */
export type AvatarVisualState =
  | "idle"
  | "listening"
  | "thinking"
  | "speaking"
  | "working"
  | "waiting"
  | "celebrating"
  | "error";

export interface AvatarEngine {
  state: AvatarVisualState;
  speaking: boolean;
}

export const AVATAR_STATE_LABELS: Record<AvatarVisualState, string> = {
  idle: "待机中",
  listening: "在听你说",
  thinking: "思考中",
  speaking: "说话中",
  working: "处理中",
  waiting: "等你确认",
  celebrating: "完成啦",
  error: "出了点问题",
};
