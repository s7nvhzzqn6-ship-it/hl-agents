import type {
  AttachmentView,
  BotSummary,
  ConversationHistoryEntry,
  ServerEvent,
  TurnView,
  WorkspaceEnvironment,
} from "@hl/contracts";
import { normalizePlan, normalizeToolSteps, parseToolData, summarizeToolArgs } from "@hl/contracts";
import type { BotAvatarPhase } from "../bot-avatar.tsx";

/** degraded = SSE 长连不通但 HTTP 会话可用（例如移动网络/第三方浏览器缓冲 SSE） */
export type Connection = "connecting" | "open" | "degraded" | "reconnecting";

export type RunPayload = Extract<ServerEvent, { type: "run" }>["event"];
export type PendingSend = {
  clientTurnId: string;
  input: string;
  attachments: AttachmentView[];
  botId: string;
  steering: boolean;
  /** 插话目标；不传时插到当前执行中的任务 */
  steerTurnId?: string;
  /** 显式新开任务（排队执行），即使已有任务在跑 */
  forceNew?: boolean;
  /** 从这一轮重新生成；不传则是普通新消息 */
  replayTurnId?: string;
};
export type PendingAttachment = AttachmentView & { uploading?: boolean; previewUrl?: string };
export const MAX_ATTACHMENTS = 8;
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const INPUT_HISTORY_LIMIT = 100;

/** 主对话首屏只渲染最近这些轮次，更早的按需向上展开 */
export const CHAT_RECENT_TURNS = 20;
/** 手机端首屏轮次更少：切换 Bot 时一次挂载的长对话树更小，交互更跟手 */
export const CHAT_MOBILE_RECENT_TURNS = 10;
/** 每次向上加载的页数大小；与 /history 的单页上限一致 */
export const CHAT_HISTORY_PAGE_SIZE = 20;

/** 主对话首屏可见轮数（PC 20 轮，手机 10 轮） */
export function initialVisibleTurnCount(): number {
  return isMobileClient() ? CHAT_MOBILE_RECENT_TURNS : CHAT_RECENT_TURNS;
}

/** 本地向前展开历史时的步长（手机端小步展开，避免一次插入过多节点卡顿） */
export function visibleTurnStep(): number {
  return isMobileClient() ? CHAT_MOBILE_RECENT_TURNS : CHAT_HISTORY_PAGE_SIZE;
}

/** 手机 / 触屏设备：放宽流式合并间隔、关闭后台预热，把带宽与主线程留给当前对话 */
export function isMobileClient(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(max-width: 768px), (pointer: coarse)").matches;
}

/**
 * 合并 /api/bots 的轮询结果：内容没变时保留旧数组与旧 Bot 对象引用，
 * 避免每次状态心跳都让整棵对话树和侧栏重新渲染；
 * Bot 自身字段变化时仍复用未变的 avatar 引用，历史 TurnBlock 才不会全部失效。
 */
export function reconcileBots(previous: BotSummary[], next: BotSummary[]): BotSummary[] {
  const cache = new Map(previous.map((bot) => [bot.id, bot]));
  let changed = previous.length !== next.length;
  const merged = next.map((bot, index) => {
    const prev = cache.get(bot.id) ?? previous[index];
    if (!prev) {
      changed = true;
      return bot;
    }
    if (previous[index] !== prev) changed = true;
    if (JSON.stringify(prev) === JSON.stringify(bot)) return prev;
    changed = true;
    const avatar =
      prev.avatar && bot.avatar && prev.avatar.shape === bot.avatar.shape && prev.avatar.color === bot.avatar.color
        ? prev.avatar
        : bot.avatar;
    return avatar === bot.avatar ? bot : { ...bot, avatar };
  });
  return changed ? merged : previous;
}

/** 历史日志里只有 turn.start 的轮次没有完整 Turn，补成只读卡片 */
export function historyTurnOf(entry: ConversationHistoryEntry, botId: string): TurnView | null {
  if (entry.turn) {
    if (entry.turn.internal) return null;
    return entry.turn.status === "running"
      ? { ...entry.turn, status: "interrupted" }
      : entry.turn;
  }
  return {
    id: entry.turnId,
    botId,
    clientTurnId: entry.turnId,
    status: "interrupted",
    startedAt: entry.startedAt,
    user: entry.user,
    tools: [],
  };
}

/** 把 /history 的倒序条目转成可前置的 Turn；seen 跨页去重 */
export function collectHistoryTurns(
  entries: ConversationHistoryEntry[],
  botId: string,
  seen: Set<string>,
): TurnView[] {
  const added: TurnView[] = [];
  for (const entry of entries) {
    const turn = historyTurnOf(entry, botId);
    if (!turn || seen.has(turn.id)) continue;
    seen.add(turn.id);
    added.push(turn);
  }
  return added;
}

export interface QuickCommand {
  id: string;
  name: string;
  text: string;
  builtin?: boolean;
}

export const BUILTIN_QUICK_COMMANDS: QuickCommand[] = [
  { id: "compact", name: "压缩上下文", text: "/compact", builtin: true },
  { id: "computer", name: "批准电脑操作", text: "/computer", builtin: true },
  { id: "openui", name: "OpenUI 效果展示", text: "/openui", builtin: true },
  { id: "summarize", name: "总结", text: "请总结下面内容的要点：\n", builtin: true },
  { id: "translate", name: "翻译", text: "请把下面的内容翻译成中文：\n", builtin: true },
  { id: "explain", name: "解释", text: "请用通俗的语言解释下面内容：\n", builtin: true },
  {
    id: "review",
    name: "代码审查",
    text: "请审查下面代码的潜在问题，并给出修改建议：\n",
    builtin: true,
  },
  { id: "concise", name: "简洁回答", text: "请用不超过三句话回答：\n", builtin: true },
];

const QUICK_COMMANDS_KEY = "hl.quickCommands";

export function loadQuickCommands(): QuickCommand[] {
  try {
    const raw = JSON.parse(localStorage.getItem(QUICK_COMMANDS_KEY) ?? "[]") as unknown;
    if (!Array.isArray(raw)) return BUILTIN_QUICK_COMMANDS;
    const custom = raw
      .filter((item): item is QuickCommand =>
        Boolean(
          item &&
            typeof item === "object" &&
            typeof (item as QuickCommand).id === "string" &&
            typeof (item as QuickCommand).name === "string" &&
            typeof (item as QuickCommand).text === "string" &&
            !(item as QuickCommand).builtin,
        ),
      )
      .slice(0, 50);
    return [...BUILTIN_QUICK_COMMANDS, ...custom];
  } catch {
    return BUILTIN_QUICK_COMMANDS;
  }
}

export function saveQuickCommands(commands: QuickCommand[]): void {
  try {
    localStorage.setItem(
      QUICK_COMMANDS_KEY,
      JSON.stringify(commands.filter((command) => !command.builtin)),
    );
  } catch {
    // 隐私模式下 localStorage 不可写，忽略即可
  }
}

export interface VoiceSettings {
  input: boolean;
  output: boolean;
}

const VOICE_KEY = "hl.voice";

export function loadVoiceSettings(): VoiceSettings {
  try {
    const parsed = JSON.parse(localStorage.getItem(VOICE_KEY) ?? "{}") as Partial<VoiceSettings>;
    return { input: parsed.input === true, output: parsed.output === true };
  } catch {
    return { input: false, output: false };
  }
}

export function saveVoiceSettings(value: VoiceSettings): void {
  try {
    localStorage.setItem(VOICE_KEY, JSON.stringify(value));
  } catch {
    // 忽略隐私模式写入失败
  }
}

export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  start(): void;
  stop(): void;
}

export function speechRecognitionCtor():
  | (new () => SpeechRecognitionLike)
  | undefined {
  const scope = window as Window & {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition;
}

export function inputHistoryKey(botId: string): string {
  return "hl.inputHistory." + botId;
}

export function loadInputHistory(botId: string): string[] {
  try {
    const raw = localStorage.getItem(inputHistoryKey(botId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .slice(-INPUT_HISTORY_LIMIT);
  } catch {
    return [];
  }
}

export function saveInputHistory(botId: string, entries: string[]): void {
  try {
    localStorage.setItem(inputHistoryKey(botId), JSON.stringify(entries));
  } catch {
    // 隐私模式或存储满时忽略
  }
}

export const BOT_DONE_TTL_MS = 5 * 60_000;
export const BOT_SEEN_PREFIX = "hl.botSeen.";
export interface PopupPos {
  right: number;
  bottom: number;
  width: number;
  maxHeight: number;
}

/** 悬浮面板贴着触发图标：底边在图标上方几像素，水平以图标中心对齐，窄屏钳制在视口内 */
export function popupPosition(anchor: DOMRect, width: number, cap: number): PopupPos {
  const margin = 12;
  const gap = 6;
  const panelWidth = Math.max(200, Math.min(width, window.innerWidth - margin * 2));
  const anchorCenter = (anchor.left + anchor.right) / 2;
  const maxLeft = Math.max(margin, window.innerWidth - margin - panelWidth);
  const left = Math.min(Math.max(margin, anchorCenter - panelWidth / 2), maxLeft);
  const right = window.innerWidth - left - panelWidth;
  const available = Math.max(120, anchor.top - margin - gap);
  return {
    right,
    bottom: Math.max(margin, window.innerHeight - anchor.top + gap),
    width: panelWidth,
    maxHeight: Math.max(120, Math.min(available, cap, window.innerHeight - margin * 2)),
  };
}

export function seenCompletionOf(botId: string): string | null {
  try {
    return localStorage.getItem(BOT_SEEN_PREFIX + botId);
  } catch {
    return null;
  }
}

export function markCompletionSeen(bot: BotSummary | undefined): void {
  if (!bot?.lastTurn) return;
  try {
    localStorage.setItem(BOT_SEEN_PREFIX + bot.id, bot.lastTurn.id);
  } catch {
    // 忽略隐私模式
  }
}

/**
 * 侧栏头像是否播放持续动画：当前 Bot 或正在执行/等待确认的 Bot。
 * 仅“刚完成”状态不再长期播放循环动画，避免多个 Bot 同时消耗手机端主线程。
 */
export function shouldAnimateSidebarAvatar(active: boolean, phase: BotAvatarPhase): boolean {
  return (
    active ||
    phase === "thinking" ||
    phase === "working" ||
    phase === "waiting" ||
    phase === "blocked"
  );
}

/** 把宿主的活动态 + 最近终态折叠成侧栏头像要显示的六态。 */
export function displayPhaseOf(bot: BotSummary): BotAvatarPhase {
  const active = bot.phase ?? (bot.runtime === "running" ? "thinking" : "idle");
  if (active !== "idle") return active;
  const last = bot.lastTurn;
  if (!last) return "idle";
  if (last.status !== "done" && last.status !== "failed") return "idle";
  if (Date.now() - last.endedAt > BOT_DONE_TTL_MS) return "idle";
  if (seenCompletionOf(bot.id) === last.id) return "idle";
  return last.status === "done" ? "done" : "blocked";
}

export function applyRun(turn: TurnView, event: RunPayload): TurnView {
  if (event.type === "text" && turn.assistant) {
    return {
      ...turn,
      assistant: { ...turn.assistant, content: (turn.assistant.content ?? "") + event.delta },
    };
  }
  if (event.type === "thinking" && turn.assistant) {
    return {
      ...turn,
      assistant: { ...turn.assistant, thinking: (turn.assistant.thinking ?? "") + event.delta },
    };
  }
  if (event.type === "tool_call") {
    if (turn.tools.some((tool) => tool.callId === event.call.id)) return turn;
    return {
      ...turn,
      tools: [
        ...turn.tools,
        {
          callId: event.call.id,
          name: event.call.name,
          state: "running",
          summary: summarize(event.call.name, event.call.arguments),
        },
      ],
    };
  }
  if (event.type === "tool_result") {
    const plan = normalizePlan(event.result.meta?.plan);
    const steps = normalizeToolSteps(event.result.meta?.computerSteps);
    return {
      ...turn,
      plan: plan ?? turn.plan,
      tools: turn.tools.map((tool) =>
        tool.callId === event.call.id
          ? {
              ...tool,
              state: event.result.ok ? "done" : "error",
              preview: preview(event.result.content),
              errorCode: event.result.error?.code,
              data: event.result.ok ? parseToolData(event.result.content, event.call.name) : undefined,
              ...(steps ? { steps } : {}),
            }
          : tool,
      ),
    };
  }
  return turn;
}

export function formatBytes(size: number): string {
  if (size < 1024) return size + " B";
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + " KB";
  return (size / (1024 * 1024)).toFixed(1) + " MB";
}


export function pendingTurn(
  clientTurnId: string,
  input: string,
  botId: string,
  attachments: AttachmentView[] = [],
): TurnView {
  const now = Date.now();
  return {
    id: "pending-" + clientTurnId,
    botId,
    clientTurnId,
    status: "running",
    startedAt: now,
    user: {
      id: "pending-user-" + clientTurnId,
      role: "user",
      content: input,
      attachments: attachments.length ? attachments : undefined,
      createdAt: now,
    },
    assistant: {
      id: "pending-assistant-" + clientTurnId,
      role: "assistant",
      content: "",
      thinking: "",
      deliveryStatus: "streaming",
      createdAt: now,
    },
    tools: [],
  };
}

/** 与宿主落盘共用同一摘要规则：执行中就能看到完整命令行，完成后展示不会漂移 */
export const summarize = summarizeToolArgs;

export function preview(content: string): string {
  return content.trim().split("\n").slice(0, 6).join("\n").slice(0, 1200);
}

export function newClientTurnId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && "randomUUID" in cryptoApi) return "ct-" + cryptoApi.randomUUID();
  return "ct-" + Date.now() + "-" + Math.random().toString(16).slice(2);
}

export function initials(name: string): string {
  return name.trim().slice(0, 2) || "hl";
}

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return (value / 1_000_000).toFixed(2) + "M";
  if (value >= 1000) return (value / 1000).toFixed(1) + "k";
  return String(value);
}

export function formatClock(value: number): string {
  return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}


const followFrames = new WeakMap<HTMLElement, number>();

/** 是否正在执行底部跟随动画（用于忽略程序化滚动触发的 onScroll 误判） */
export function isFollowBottomActive(node: HTMLElement | null): boolean {
  return Boolean(node && followFrames.has(node));
}

/** 取消进行中的底部跟随动画（用户上滚 / 组件切换时调用） */
export function cancelFollowBottom(node: HTMLElement | null): void {
  if (!node) return;
  const frame = followFrames.get(node);
  if (frame !== undefined) {
    cancelAnimationFrame(frame);
    followFrames.delete(node);
  }
}

/**
 * 平滑跟随底部：用指数缓动持续追当前 scrollHeight，动画进行中再次调用只复用现有 rAF 循环，
 * 不重置进度；因此流式文字 / 执行步骤高频追加时仍连续跟手、不抖不卡。
 * durationMs <= 0 表示立即定位到底部（首屏加载用）。
 */
export function followBottom(node: HTMLElement | null, durationMs = 200): void {
  if (!node) return;
  if (durationMs <= 0) {
    cancelFollowBottom(node);
    node.scrollTop = Math.max(0, node.scrollHeight - node.clientHeight);
    return;
  }
  // 已有循环每帧都会读取最新 scrollHeight，重复调用不再重启动画
  if (followFrames.has(node)) return;
  const tau = Math.max(32, durationMs * 0.32);
  let lastAt = performance.now();
  const tick = (now: number): void => {
    if (!node.isConnected) {
      followFrames.delete(node);
      return;
    }
    const target = Math.max(0, node.scrollHeight - node.clientHeight);
    const current = node.scrollTop;
    const diff = target - current;
    if (Math.abs(diff) < 0.5) {
      node.scrollTop = target;
      followFrames.delete(node);
      return;
    }
    const delta = Math.min(64, Math.max(1, now - lastAt));
    lastAt = now;
    const alpha = 1 - Math.exp(-delta / tau);
    node.scrollTop = current + diff * alpha;
    followFrames.set(node, requestAnimationFrame(tick));
  };
  followFrames.set(node, requestAnimationFrame(tick));
}

export function statusLabel(phase: string): string {
  if (phase === "working") return "正在处理";
  if (phase === "thinking") return "思考中";
  if (phase === "waiting") return "等待确认";
  if (phase === "done") return "刚完成";
  if (phase === "blocked") return "已阻止";
  return "待命";
}

export function statusPillClass(phase: string): string {
  if (phase === "working") return "border-black/[0.08] bg-black/[0.07] text-zinc-800";
  if (phase === "thinking") return "border-sky-500/20 bg-sky-400/[0.10] text-sky-700";
  if (phase === "waiting") return "border-amber-500/30 bg-amber-400/[0.18] text-amber-700";
  if (phase === "blocked") return "border-rose-500/30 bg-rose-400/[0.08] text-rose-600";
  if (phase === "done") return "border-emerald-500/20 bg-emerald-400/[0.12] text-emerald-700";
  return "border-black/[0.08] bg-black/[0.03] text-zinc-500";
}

/** 标题栏的状态圆点：语义与状态胶囊一致，但只用一个小色点，不抢身份信息的视觉权重 */
export function statusDotClass(phase: string): string {
  if (phase === "thinking") return "bg-sky-500";
  if (phase === "waiting") return "bg-amber-500";
  if (phase === "blocked") return "bg-rose-500";
  if (phase === "done") return "bg-emerald-500";
  if (phase === "working") return "bg-zinc-500";
  return "bg-zinc-400";
}

export type BotPresence = "online" | "busy" | "paused" | "offline" | "error";

/** Bot 的在线状态：与服务断开即离线；其余按运行态区分忙碌 / 暂停 / 异常 */
export function botPresence(bot: BotSummary, connection: Connection): BotPresence {
  // degraded：HTTP 能通信、只是实时推送弱，仍视为在线
  if (connection !== "open" && connection !== "degraded") return "offline";
  if (bot.status === "retired") return "offline";
  if (bot.status === "paused") return "paused";
  if (bot.runtime === "error") return "error";
  if (bot.runtime === "running" || bot.runtime === "waiting_input" || bot.phase !== "idle") {
    return "busy";
  }
  return "online";
}

export function presenceDotClass(presence: BotPresence): string {
  if (presence === "online") return "bg-emerald-400";
  if (presence === "busy") return "bg-amber-400";
  if (presence === "error") return "bg-rose-500";
  if (presence === "paused") return "bg-zinc-400";
  return "bg-zinc-300";
}

export function presenceLabel(presence: BotPresence): string {
  if (presence === "online") return "在线";
  if (presence === "busy") return "处理中";
  if (presence === "error") return "异常";
  if (presence === "paused") return "已暂停";
  return "离线";
}

/** 本机环境的展示名；内部键沿用 windows 以兼容旧配置与已存数据 */
export function nativeEnvLabel(platform?: string): string {
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  if (platform === "win32") return "Windows";
  return "本机";
}

export function workspaceEnvLabel(env: WorkspaceEnvironment, platform?: string): string {
  if (env === "remote") return "远端目录 · SSH";
  return env === "wsl" ? "WSL · Linux" : nativeEnvLabel(platform);
}

export function workspaceEnvShortLabel(env: WorkspaceEnvironment, platform?: string): string {
  if (env === "remote") return "远端";
  return env === "wsl" ? "WSL" : nativeEnvLabel(platform);
}

export interface WorkspaceEnvOption {
  env: WorkspaceEnvironment;
  label: string;
}

/**
 * 只返回宿主真正可用的环境：
 * - 非 Windows 宿主只有本机环境，绝不出现 WSL；
 * - Windows 宿主在 WSL 可用时才追加 WSL。
 */
export function workspaceEnvOptions(
  platform?: string,
  wslSupported?: boolean,
  remoteSupported?: boolean,
): WorkspaceEnvOption[] {
  const options: WorkspaceEnvOption[] = [{ env: "windows", label: nativeEnvLabel(platform) }];
  if (platform === "win32" && wslSupported) options.push({ env: "wsl", label: "WSL · Linux" });
  if (remoteSupported !== false) options.push({ env: "remote", label: "远端目录 · SSH" });
  return options;
}

/** 随宿主平台切换的路径占位符，避免 macOS / Linux 上出现 D:\\ 示例 */
export function workspacePathPlaceholder(
  env: WorkspaceEnvironment,
  platform?: string,
  kind: "project" | "skills" | "directory" = "project",
): string {
  if (env === "wsl" || env === "remote") return kind === "directory" ? "/home/you" : `/home/you/${kind}`;
  if (platform === "darwin") return kind === "directory" ? "/Users/you" : `/Users/you/${kind}`;
  if (platform === "linux") return kind === "directory" ? "/home/you" : `/home/you/${kind}`;
  if (platform === "win32") {
    if (kind === "skills") return "D:\\path\\to\\skills";
    if (kind === "project") return "D:\\path\\to\\workspace";
    return "D:\\path";
  }
  return kind === "directory" ? "/path/to" : `/path/to/${kind}`;
}

/** 工作区输入框下方的一句话说明，按宿主平台给出真实执行环境 */
export function workspaceEnvHint(env: WorkspaceEnvironment, platform?: string): string {
  if (env === "remote") return "远端目录：逻辑仍在本地执行；填写远端服务器上的绝对路径，文件与命令经 SSH 执行。";
  if (env === "wsl") return "填写或选择 WSL 中的 Linux 绝对路径，命令在 WSL Linux 环境执行。";
  if (platform === "darwin") return "填写或选择 macOS 绝对路径，命令直接在本机执行。";
  if (platform === "linux") return "填写或选择 Linux 绝对路径，命令直接在本机执行。";
  if (platform === "win32") return "填写或选择 Windows 绝对路径，命令使用 Git Bash 执行。";
  return "填写或选择宿主机上的绝对路径，命令在本机执行。";
}


