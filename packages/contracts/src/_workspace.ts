import type { RunEvent } from "@hl/agent-core";
import type { Usage } from "@hl/ai";

/** 从 index.ts 拆出的workspace 契约（纯类型/运行时值按域分组）。 */

export type UiFontSize = "sm" | "md" | "lg";
/** 界面主题；system 跟随操作系统 */
export type UiTheme = "light" | "dark" | "system";
/**
 * 工作目录运行环境。
 * windows = 宿主本机（Windows 用 Git Bash；macOS / Linux 直接用本机 Shell），
 * wsl = Windows 上的 Linux 子系统。非 Windows 宿主不应出现 wsl。
 * remote = 通过 SSH 连接的远端服务器目录（工作目录、技能、执行手都在远端）。
 */
export type WorkspaceEnvironment = "windows" | "wsl" | "remote";

/** 远端连接的认证方式 */
export type RemoteAuthMethod = "password" | "privateKey" | "agent";

/**
 * 远端 SSH 连接配置（落盘结构）。
 * 凭证不落明文：password / privateKey 的内容以 vault:// 引用存放，明文只在建立连接时解析。
 * agent 方式使用本机 ssh-agent（SSH_AUTH_SOCK），不需要 credentialRef。
 */
export interface RemoteConnection {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  auth: RemoteAuthMethod;
  /** vault:// 引用：密码或私钥 PEM 文本；agent 方式留空 */
  credentialRef?: string;
  /** vault:// 引用：私钥口令（可选） */
  passphraseRef?: string;
  /** 连接与命令超时（秒）；留空用默认 15 秒 */
  timeoutSeconds?: number;
  /** SSH 主机公钥 SHA-256 指纹（hex）；配置后严格校验，防止 MITM。留空为兼容旧配置 */
  hostFingerprint?: string;
  createdAt?: number;
  updatedAt?: number;
}

/**
 * 给前端的远端连接视图：绝不含凭证明文。
 * credentialRef / passphraseRef 是 vault:// 引用（非明文），仅用于编辑表单回填下拉框。
 */
export interface RemoteConnectionView {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  auth: RemoteAuthMethod;
  hasCredential: boolean;
  hasPassphrase: boolean;
  credentialRef?: string;
  passphraseRef?: string;
  timeoutSeconds?: number;
  hostFingerprint?: string;
}

/** 交互终端会话视图：打开终端后返回给前端，说明它实际连到了哪种环境 */
export interface ShellSessionView {
  /** 会话 id（等于 botId：每个 Bot 同时只有一个终端会话） */
  id: string;
  botId: string;
  env: WorkspaceEnvironment;
  /** 终端实际的工作目录（wsl 已转成 Linux 路径，remote 为远端绝对路径） */
  cwd: string;
  /** 启动的 shell 标识，如 bash / powershell.exe / ssh */
  shell: string;
  /** 当前是否存活 */
  alive: boolean;
  /** remote 环境对应的连接名（仅展示用，不含凭证） */
  connectionName?: string;
}

/**
 * 终端 WebSocket 协议（/api/shell/ws?botId=xxx）。
 * 连接建立后服务端先发 opened（含回放），随后是双向 data / resize；
 * 前端重连只需重新建立连接，回放由服务端缓存补发。
 */
export type ShellClientMessage =
  | { type: "data"; data: string }
  | { type: "resize"; cols: number; rows: number }
  | { type: "restart" };

export type ShellServerMessage =
  | { type: "opened"; session: ShellSessionView; replay: string }
  | { type: "data"; data: string }
  | { type: "exited"; code: number | null; signal: string | null }
  | { type: "error"; message: string };

/** 「测试连接」结果：返回远端基本环境，便于目录/技能扫描 */
export interface RemoteConnectionTestResult {
  ok: boolean;
  message?: string;
  /** 远端 uname -s，如 Linux / Darwin */
  platform?: string;
  /** 远端 home 绝对路径 */
  home?: string;
  /** 远端默认 shell 的绝对路径 */
  shell?: string;
}

/** 电脑操作运行模式：disabled 不注册工具；readonly 仅观测；manual 需 /computer 批准；auto 自由调用 */
export interface RemoteInfo {
  enabled: boolean;
  urls: string[];
  pairingUrls: string[];
  expiresAt: number | null;
}

/** 桌面端自动更新的检查结果；Web 版返回 unsupported */
export interface UpdateStatusView {
  status: "latest" | "available" | "unsupported" | "error";
  current: string;
  latest?: string;
  message?: string;
}

/** 局域网访问开关状态；supported=false 表示当前运行形态（Web）不支持切换 */
export interface LanInfo {
  supported: boolean;
  enabled: boolean;
  restartRequired?: boolean;
}

/** 配置与数据根目录（home）；supported=false 表示只能通过环境变量 HL_HOME 修改 */
export interface HomeInfo {
  supported: boolean;
  current: string;
  defaultPath?: string;
  restartRequired?: boolean;
}

/**
 * 云端映射（frp）配置。用户在桌面端「远程连接」界面填写，
 * 由 Electron 主进程保存到 desktop.json，不写入任何用户可编辑的配置文件。
 */
export interface FrpConfig {
  /** 是否启用云端映射 */
  enabled: boolean;
  /** frps 服务器地址（IP 或域名） */
  serverAddr: string;
  /** frps 控制端口 */
  serverPort: number;
  /** 连接令牌，与服务端 auth.token 一致 */
  token: string;
  /** 映射到云端的远程端口 */
  remotePort: number;
  /**
   * 云端对外访问地址，用于生成手机扫码的配对链接并加入 host 的 Host 白名单。
   * 例如 http://111.228.50.55:1996 或 https://hl.example.com
   */
  publicUrl: string;
}

/** 云端映射（frp）运行状态 */
export interface FrpStatus {
  /** 当前形态是否支持（Web 端为 false） */
  supported: boolean;
  /** 是否已配置并启用 */
  enabled: boolean;
  /** stopped=未连接 / starting=连接中 / running=已连接 / error=出错 */
  state: "stopped" | "starting" | "running" | "error";
  /** 状态说明或错误原因 */
  message?: string;
  /** 当前使用的配置（令牌以脱敏形式返回） */
  config?: FrpConfig;
}

/** 目录选择器：单个子目录条目，path 可直接回填到工作区输入框 */
export interface DirectoryEntryView {
  name: string;
  path: string;
}

export interface DirectoryListingView {
  /** 当前目录，按环境归一化（wsl 时为 Linux 绝对路径） */
  path: string;
  parent: string | null;
  entries: DirectoryEntryView[];
  /** 该环境是否可用（wsl 在无 wsl.exe 的宿主上为 false） */
  supported: boolean;
  error?: string;
}

/** 工作区目录浏览：单个条目（目录或文件） */
export interface WorkspaceEntryView {
  name: string;
  /** workspace 相对路径，用 / 分隔 */
  path: string;
  kind: "dir" | "file";
  /** kind === "file" 时给出字节数 */
  size?: number;
}

/** 工作区概要：给空状态展示真实工作区名 */
export interface WorkspaceInfoView {
  root: string;
  available: boolean;
}

/** 工作面板文件管理器：某个目录下的一页条目（按需加载，不一次扫全树） */
export interface WorkspaceTreeView {
  /** 工作区根目录名（basename），用于空状态展示 */
  root: string;
  /** 当前列出的目录相对路径，"" 表示工作区根 */
  path: string;
  entries: WorkspaceEntryView[];
  /** 达到单页上限时为 true */
  truncated: boolean;
  error?: string;
}

/** 工作区文件名搜索结果条目 */
export interface WorkspaceSearchEntryView {
  path: string;
  name: string;
  size: number;
}

/** 工作区文件名搜索结果：达到上限时 truncated 为 true，提示用户结果不完整 */
export interface WorkspaceSearchResultView {
  results: WorkspaceSearchEntryView[];
  truncated: boolean;
}

/** 工作区 Git 状态里的一条改动 */
export interface WorkspaceGitChangeView {
  path: string;
  /** M=修改 A=新增 D=删除 R=重命名 ?=未跟踪 */
  mark: "M" | "A" | "D" | "R" | "?";
  added: number;
  removed: number;
}

/** 工作面板审阅 / 文件管理器顶部的真实 Git 状态 */
export interface WorkspaceGitStatusView {
  /** 工作区是否由 Git 管理；false 时 changes 为空 */
  available: boolean;
  /** 当前分支；分离头时为 HEAD */
  branch: string;
  changes: WorkspaceGitChangeView[];
  error?: string;
}

/** 单个文件的 diff 文本（审阅面板展开用） */
export interface WorkspaceGitDiffView {
  path: string;
  patch: string;
  /** 超过上限时为 true，patch 已截断 */
  truncated: boolean;
  error?: string;
}

