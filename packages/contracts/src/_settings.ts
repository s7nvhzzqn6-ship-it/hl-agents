
/** 从 index.ts 拆出的settings 契约（纯类型/运行时值按域分组）。 */

import type { ModelEntryView } from "./_provider.ts";
import type { RemoteConnectionView, UiFontSize, UiTheme, WorkspaceEnvironment } from "./_workspace.ts";
import type { ComputerUseSettingsView } from "./_computer.ts";
import type { VoiceSettingsView } from "./_voice.ts";

/** 宿主运行环境与后台任务配置（含向量检索密钥；视图只暴露 hasEmbeddingApiKey） */
export interface RuntimeSettings {
  /** 是否允许 bash 工具；启动时无法检测到 bash 的可执行能力另由 bashAvailable 反映 */
  bashEnabled: boolean;
  /** WSL 发行版名；空字符串表示自动使用系统默认发行版 */
  wslDistro: string;
  /** WSL 默认发行版保活 */
  wslKeepAlive: boolean;
  /** Windows Git Bash 的 bash.exe 路径；空字符串自动探测 */
  bashPath: string;
  /** 本地 OCR 开关 */
  ocrEnabled: boolean;
  /** 本地 OCR 使用的 Python 路径；空字符串自动探测 */
  ocrPython: string;
  /** 自定义 ffmpeg 路径；空字符串自动探测（内置/依赖/PATH） */
  ffmpegPath: string;
  /** 自定义 ffprobe 路径；空字符串自动探测 */
  ffprobePath: string;
  /** Web/API 无头浏览器运行时开关（重启后生效） */
  headlessBrowser: boolean;
  /** 无头浏览器持久化 profile 目录 */
  headlessBrowserProfile: string;
  /** 自定义 SearXNG 兼容搜索端点；空字符串用内置搜索 */
  searchBaseUrl: string;
  /** 允许搜索端点位于内网 */
  searchAllowPrivate: boolean;
  /** 知识库向量检索开关（重启后生效） */
  embeddingEnabled: boolean;
  embeddingBaseUrl: string;
  embeddingModel: string;
  /** embeddings API Key；只在宿主配置中落盘，不通过视图返回明文 */
  embeddingApiKey?: string;
  /** 后台自进化 Worker 开关 */
  selfImprovementEnabled: boolean;
  /** 远程直连（P2P）开关；默认开启，重启宿主后生效 */
  p2pEnabled: boolean;
  /** 后台自进化扫描周期（毫秒）；最小值 5000，最大值 24 小时 */
  selfImprovementIntervalMs: number;
  /** conversation.json 保留的完整 Turn 数（20–500） */
  turnRetention: number;
}

export interface RuntimeSettingsView extends Omit<RuntimeSettings, "embeddingApiKey"> {
  hasEmbeddingApiKey: boolean;
  /** 当前宿主进程启动时是否具备 bash 能力（Windows 需检测 Git Bash） */
  bashAvailable: boolean;
}

export type RuntimeSettingsPatch = Partial<Omit<RuntimeSettings, "embeddingApiKey">> & {
  /** 非空字符串覆盖；null 清除；省略或空字符串保留原值 */
  embeddingApiKey?: string | null;
};

export type AvatarSize = "sm" | "md" | "lg";

/** 桌面端本机偏好（desktop.json；只影响当前这台电脑） */
export interface DesktopPreferences {
  /** 截屏/录屏时隐藏应用窗口（setContentProtection），默认 true */
  hideFromCapture: boolean;
  /** 内置浏览器代理配置：direct / system / auto / URL / Chromium 代理规则串 */
  browserProxy: string;
  /** 额外代理绕过规则 */
  browserProxyBypass: string;
  /** 是否在桌面显示虚拟形象「悦悦」 */
  avatarEnabled: boolean;
  /** 虚拟形象窗口始终置顶 */
  avatarAlwaysOnTop: boolean;
  /** 锁定鼠标穿透（全部点击穿透，需托盘或快捷键恢复） */
  avatarClickThrough: boolean;
  /** 虚拟形象窗口尺寸档位 */
  avatarSize: AvatarSize;
}

export type DesktopPreferencesPatch = Partial<DesktopPreferences>;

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
  /** 运行环境与后台任务配置（密钥只以 hasEmbeddingApiKey 表示） */
  runtime: RuntimeSettingsView;
  context: "auto-summary";
}

/** 思考强度设置；auto 表示不下发、使用模型默认；adaptive 表示规划/纠错步 high、常规执行步 low */
export type ReasoningEffortSetting = "auto" | "adaptive" | "off" | "low" | "medium" | "high";

/** 每 Bot 设置（右键 Bot 卡片）：名字、工作目录、选用模型、人格 */
