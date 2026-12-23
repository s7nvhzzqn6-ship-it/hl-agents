import type { RunEvent } from "@hl/agent-core";
import type { Usage } from "@hl/ai";

/** 从 index.ts 拆出的settings 契约（纯类型/运行时值按域分组）。 */

import type { ModelEntryView } from "./_provider.ts";
import type { RemoteConnectionView, UiFontSize, UiTheme, WorkspaceEnvironment } from "./_workspace.ts";
import type { ComputerUseSettingsView } from "./_computer.ts";
import type { VoiceSettingsView } from "./_voice.ts";

export interface SettingsView {
  models: ModelEntryView[];
  /** 默认模型名 */
  model: string;
  /** 默认模型供应商 */
  provider: string;
  /** 新 Bot 默认每轮步数 */
  maxSteps: number;
  /** 新 Bot 默认工具上限 */
  maxToolCalls: number;
  defaultWorkspace: string;
  /** 新 Bot 默认运行环境 */
  defaultWorkspaceEnv: WorkspaceEnvironment;
  /** 宿主操作系统（process.platform）：win32 / darwin / linux */
  hostPlatform: string;
  /** 宿主是否可用 WSL；非 Windows 恒为 false */
  wslSupported: boolean;
  /** 是否可用远端（remote）工作区环境；当前恒为 true（基于 ssh2） */
  remoteSupported: boolean;
  /** 已保存的远端连接（不含凭证明文），供全局管理与 Bot 选择 */
  remoteConnections: RemoteConnectionView[];
  hostName: string;
  /** 备用模型名；空字符串表示不启用降级 */
  fallbackModel: string;
  /** 快模型名（模型池条目）；空字符串表示复用当前模型并关闭思考，用于目标定位/检查点等快判断 */
  fastModel: string;
  uiFontSize: UiFontSize;
  uiTheme: UiTheme;
  /** 电脑操作设置 */
  computer: ComputerUseSettingsView;
  /** 语音通话设置（只含 hasApiKey/ready，不泄漏密钥） */
  voice: VoiceSettingsView;
  context: "auto-summary";
}

/** 思考强度设置；auto 表示不下发、使用模型默认；adaptive 表示规划/纠错步 high、常规执行步 low */
export type ReasoningEffortSetting = "auto" | "adaptive" | "off" | "low" | "medium" | "high";

/** 每 Bot 设置（右键 Bot 卡片）：名字、工作目录、选用模型、人格 */
