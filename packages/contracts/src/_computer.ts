import type { RunEvent } from "@hl/agent-core";
import type { Usage } from "@hl/ai";

/** 从 index.ts 拆出的computer 契约（纯类型/运行时值按域分组）。 */

export type ComputerUseMode = "disabled" | "readonly" | "dry-run" | "guide" | "background" | "manual" | "auto";

/** 电脑操作工具分档：all 全部；lite 常用 */
export type ComputerToolMode = "all" | "lite";

/** 全局「电脑操作」设置（全局设置 → 电脑操作） */
export interface ComputerUseSettingsView {
  mode: ComputerUseMode;
  /** 允许模型通过 computer_set_mode 自行修改运行模式 */
  aiCanChangeMode: boolean;
  /** 截图默认缩放 0.1..1（1 = 原始分辨率） */
  defaultScale: number;
  /** 逐字输入间隔（毫秒） */
  typingIntervalMs: number;
  /** 本机键鼠拟人化速度倍数：1 = 常速拟人节奏，越大越快（0.5–5，1.1 / 1.2 可微调），默认 2 */
  inputSpeed: number;
  /** 每次滚动滚轮格数 */
  scrollUnits: number;
  /** 接管提示条停止热键（仅 Windows 生效），如 ctrl+alt+esc */
  stopHotkey: string;
  /** 接管提示条多久后自动收起并急停（分钟，0 = 不自动收起） */
  takeoverMinutes: number;
  /** 接管提示条标题文案；空则用默认 */
  takeoverMessage: string;
  /** 手动批准模式下，观测工具（截图 / 控件树 / 窗口列表）也需要批准 */
  approveObserve: boolean;
  /** 是否显示接管提示条；默认隐藏，停止热键仍生效 */
  showTakeoverBanner: boolean;
  /** Chromium 远程调试端口，供 computer_browser 只读列出标签页（0 = 关闭） */
  cdpPort: number;
  /** 工具分档：all 全部 / lite 常用 */
  toolMode: ComputerToolMode;
}

export interface ComputerStatusView {
  /** 目标平台是否支持（本机 Windows，或远端 SSH 主机上的 Linux 桌面） */
  supported: boolean;
  platform: string;
  /** local = 宿主本机；remote = Bot 远端 SSH 主机上的 Linux 桌面 */
  target?: "local" | "remote";
  /** 远端连接 id（target=remote 时） */
  remoteConnectionId?: string;
  mode: ComputerUseMode;
  toolMode: ComputerToolMode;
  /** 该 Bot 是否已通过 /computer 批准（仅 manual 模式使用） */
  approved: boolean;
  stopped: boolean;
  stopReason?: string;
  /** 接管提示条窗口进程是否在运行 */
  guardRunning: boolean;
  /** 远端桌面当前是否锁屏（仅远端目标且查询成功时） */
  sessionLocked?: boolean;
  /** 查询远端状态失败时的错误信息（状态接口仍返回 200） */
  error?: string;
}

/** /computer 命令的结果 */
export interface ComputerCommandResult {
  approved: boolean;
  /** 是否清除了急停标记并恢复（已批准的 Bot 再次输入 /computer 时） */
  resumed: boolean;
  message: string;
}

/** 电脑操作环境自检（设置页「检测环境」与 computer_doctor 共用） */
export interface ComputerDoctorView {
  supported: boolean;
  platform: string;
  /** local = 宿主本机；remote = 远端 SSH 主机上的 Linux 桌面 */
  target?: "local" | "remote";
  /** 远端 Linux 发行版 / 内核 */
  os?: string;
  /** 远端桌面会话用户名 */
  sessionUser?: string;
  /** 远端桌面会话类型：wayland / x11 */
  sessionType?: string;
  /** 远端桌面是否锁屏 */
  sessionLocked?: boolean;
  /** 远端 AT-SPI 控件树是否可用 */
  atspi?: boolean;
  atspiError?: string;
  /** 远端 /dev/uinput 键鼠注入是否可用 */
  uinput?: boolean;
  helperVersion?: string;
  powershell?: string;
  edition?: string;
  uia?: boolean;
  uiaError?: string;
  tempWritable?: boolean;
  stateDir?: string;
  stopped: boolean;
  stopReason?: string;
  guardRunning: boolean;
  mode: ComputerUseMode;
  toolMode: ComputerToolMode;
  stopHotkey: string;
  foreground?: { handle: number; title: string; process?: string };
  /** 是否具备实时截图能力（右侧远程桌面只看画面时要求） */
  capture?: boolean;
  captureError?: string;
  /** 是否具备键鼠注入能力（接管时要求） */
  input?: boolean;
  /** 远端是否可用 xclip 输入非 ASCII 文本 */
  unicodeInput?: boolean;
  /** 远端截图 / 输入相关工具检测结果 */
  tools?: {
    gnomeScreenshot?: boolean;
    xclip?: boolean;
    pillow?: boolean;
    /** 常驻录屏后端（Mutter ScreenCast + PipeWire + GStreamer）静态能力 */
    screencast?: boolean;
    /** H.264 视频流编码能力（x264enc + h264parse） */
    videoH264?: boolean;
    /** VP8 视频流编码能力（vp8enc） */
    videoVp8?: boolean;
  };
  /** 可用的视频流编码（按优先级排列，WebCodecs 解码） */
  videoCodecs?: ComputerVideoCodec[];
  error?: string;
}

/** 实时桌面视频流编码 */
export type ComputerVideoCodec = "h264" | "vp8";

/** 右侧远程桌面面板连接前的环境能力检测 */
export interface ComputerLiveCapability {
  /** 是否能显示实时画面；false 时面板只展示不支持原因 */
  supported: boolean;
  canView: boolean;
  canInput: boolean;
  reason?: string;
  platform: string;
  target?: "local" | "remote";
  targetLabel?: string;
  mode: ComputerUseMode;
  stopped: boolean;
  sessionLocked?: boolean;
  stopReason?: string;
  /** 远端可用的视频流编码（H.264 优先，VP8 兜底）；无则只走 JPEG */
  videoCodecs?: ComputerVideoCodec[];
}

/** 用户手动接管桌面会话状态 */
export interface ComputerTakeoverStatus {
  active: boolean;
  /** 到期时间戳（毫秒）；到期后输入会被拒绝，需要重新接管 */
  expiresAt?: number;
  message?: string;
}

/** 远程桌面面板的鼠标按钮；middle 主要用于中键粘贴 / 新标签页等桌面习惯 */
export type ComputerMouseButton = "left" | "right" | "middle";

/** 远程桌面面板回传给宿主的输入事件；坐标为画面物理像素 */
export type ComputerInputEvent =
  | { type: "move"; x: number; y: number }
  | { type: "down"; x: number; y: number; button: ComputerMouseButton }
  | { type: "up"; x: number; y: number; button: ComputerMouseButton }
  | { type: "click"; x: number; y: number; button: ComputerMouseButton; double?: boolean }
  | { type: "drag"; from: [number, number]; to: [number, number] }
  | { type: "scroll"; x: number; y: number; direction: "up" | "down" | "left" | "right"; clicks?: number }
  /** 高精度滚轮：delta 为像素/行累计量，deltaY 正数向下、deltaX 正数向右 */
  | { type: "wheel"; x: number; y: number; deltaX?: number; deltaY?: number }
  | { type: "keys"; keys: string[] }
  | { type: "keydown"; keys: string[] }
  | { type: "keyup"; keys: string[] }
  | { type: "text"; text: string };

/** 一帧远程桌面画面的元信息（HTTP 头或 WebSocket 二进制帧头） */
export interface ComputerFrameMeta {
  width: number;
  height: number;
  virtualOffset: [number, number];
  scale: number;
  mime: "image/jpeg" | "image/png" | "video/h264" | "video/vp8";
  bytes: number;
  capturedAt: string;
  /** 单调递增的帧序号；仅更新光标（不重传画面）的元数据帧也可能递增 */
  seq?: number;
  /** 目标桌面当前光标位置（物理屏幕坐标，含虚拟屏原点）；用于观察 Bot 操作时叠加显示 */
  cursor?: [number, number];
  /** 视频帧编码（H.264 / VP8） */
  codec?: ComputerVideoCodec;
  /** 视频帧是否为关键帧（解码器初始化 / 错误恢复） */
  keyframe?: boolean;
  /** H.264 avcC 解码配置（base64），随帧下发便于迟到/重连客户端立即解码 */
  description?: string;
  /** 远端剪贴板变化事件（随一条空画面元信息帧下发，不重传图像） */
  clipboard?: string;
}

/** 客户端可请求的实时流编码；jpeg 为图像帧，h264/vp8 为 WebCodecs 视频帧 */
export type ComputerLiveCodec = "jpeg" | ComputerVideoCodec;

/** 右侧远程桌面 WebSocket 流参数（越界值由服务端夹取） */
export interface ComputerLiveStreamConfig {
  /** 截图缩放 0.1..1；1 = 原始分辨率 */
  scale: number;
  /** 目标帧率 1..60 */
  fps: number;
  /** JPEG 质量 30..95；视频模式下用于换算目标码率 */
  quality: number;
  /** 编码方式；缺省为 jpeg（兼容旧客户端） */
  codec?: ComputerLiveCodec;
}

/** 客户端 → 宿主：配置变更、接管输入或本机剪贴板同步 */
export type ComputerLiveClientMessage =
  | ({ type: "config" } & Partial<ComputerLiveStreamConfig>)
  | { type: "input"; event: ComputerInputEvent }
  | { type: "clipboard"; text: string };

/** 宿主 → 客户端（文本消息）：握手结果、错误或远端剪贴板；画面帧走同样的二进制帧格式 */
export type ComputerLiveServerMessage =
  | { type: "ready"; capability: ComputerLiveCapability }
  | { type: "error"; message: string; /** 为 true 时前端不再重连 */ fatal?: boolean }
  | { type: "clipboard"; text: string };

