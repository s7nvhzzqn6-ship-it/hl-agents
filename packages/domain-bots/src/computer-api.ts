import type { AppConfig } from "@hl/harness";
import {
  captureComputerFrame,
  computerInputPayload,
  createLinuxLocalBackend,
  createMacLocalBackend,
  createRemoteLinuxBackend,
  getComputerBackend,
  isComputerStopped,
  normalizeLiveConfig,
  probeComputer,
  type ComputerBackend,
  type ComputerInputControl,
  type ComputerLiveConfig,
  type ComputerLiveFrame,
  type ComputerLiveStream,
} from "@hl/harness";
import { InputError } from "@hl/harness";
import type {
  ComputerCommandResult,
  ComputerDoctorView,
  ComputerFrameMeta,
  ComputerInputEvent,
  ComputerLiveCapability,
  ComputerStatusView,
  ComputerTakeoverStatus,
  ComputerUseMode,
  ComputerUseSettingsView,
  WorkspaceEnvironment,
} from "@hl/contracts";
import { DEFAULT_BOT_ID } from "./bots.ts";
import type { ConversationState } from "@hl/domain-bots";
import type { ModelEntry, SettingsStore } from "./settings.ts";
import { HttpError } from "@hl/contracts";

export interface ComputerLiveSessionSink {
  onFrame(frame: ComputerLiveFrame): void;
  onError(message: string): void;
  onClose(): void;
}

export interface ComputerLiveInputResult {
  ok: boolean;
  message?: string;
}

export interface ComputerLiveSessionHandle {
  input(event: ComputerInputEvent): ComputerLiveInputResult;
  /** 本机剪贴板 → 远端（仅接管会话有效，服务端再次校验门禁） */
  setClipboard(text: string): void;
  configure(next: Partial<ComputerLiveConfig>): void;
  close(): void;
}

interface Ctx {
  config: AppConfig;
  models: ModelEntry[];
  model: string;
  fallbackModel: string;
  fastModel: string;
  defaults: {
    maxSteps: number;
    maxToolCalls: number;
    workspace: string;
    workspaceEnv: WorkspaceEnvironment;
    hostName: string;
    uiFontSize: "sm" | "md" | "lg";
    uiTheme: "light" | "dark" | "system";
  };
  computerSettings: ComputerUseSettingsView;
  voiceSettings: import("@hl/contracts").VoiceSettings;
  runtimeSettings: import("@hl/contracts").RuntimeSettings;
  computerApprovals: Set<string>;
  /** 用户手动接管桌面会话：botId -> 到期时间戳（毫秒） */
  computerTakeovers: Map<string, number>;
  /** 远程桌面能力探测短缓存 */
  computerProbeCache: Map<string, { at: number; doctor: ComputerDoctorView }>;
  settings: SettingsStore;
  states: Map<string, ConversationState>;
  /** 桌面端注入的键鼠控制（Electron 主进程有 TCC 授权），本机 macOS 后端使用 */
  computerInputControl?: ComputerInputControl;
  remoteRegistry(): import("./remote-registry.ts").RemoteRegistry;
  rebuildChangedRuntimes(): void;
  computerStatusView(botId?: string): Promise<ComputerStatusView>;
  computerDoctor(
    botId?: string,
    options?: { lightweight?: boolean },
  ): Promise<ComputerDoctorView>;
  computerResetProbeCache(botId?: string): void;
  computerLiveCapability(
    botId?: string,
    options?: { refresh?: boolean; allowStale?: boolean },
  ): Promise<ComputerLiveCapability>;
  computerLiveSession(
    botId?: string,
    config?: Partial<ComputerLiveConfig>,
    handlers?: ComputerLiveSessionSink,
  ): Promise<ComputerLiveSessionHandle>;
}

const COMPUTER_MODES: ComputerUseMode[] = ["disabled", "readonly", "dry-run", "guide", "background", "manual", "auto"];
/** 手动接管会话有效期；期间用户可转发输入，到期后需要重新开启接管。 */
const TAKEOVER_TTL_MS = 15 * 60_000;
/**
 * 远程桌面能力探测缓存时间。
 * 远端 SSH 自检需要多次往返（1-3 秒），打开面板、点击接管、切回标签页复用近期结果；
 * 「重新检测」显式 refresh，会绕过缓存重新探测。
 */
const LIVE_PROBE_TTL_MS = 60_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasActiveTakeover(ctx: Ctx, botId: string): boolean {
  const expiresAt = ctx.computerTakeovers.get(botId);
  if (expiresAt === undefined || expiresAt <= Date.now()) {
    ctx.computerTakeovers.delete(botId);
    return false;
  }
  return true;
}

/** 按 Bot 的工作区目标选后端：SSH 远端工作区操作远端 Linux 桌面，否则操作本机 */
function backendForBot(ctx: Ctx, botId: string): ComputerBackend {
  const profile = ctx.states.get(botId)?.profile;
  if (profile?.workspaceEnv === "remote") {
    const connectionId = profile.workspaceConnectionId;
    return createRemoteLinuxBackend({
      resolve:
        connectionId !== undefined
          ? () => ctx.remoteRegistry().resolve(connectionId)
          : async () => undefined,
      connectionId: connectionId ?? "remote",
    });
  }
  // 本机目录的 Bot 操作的就是本机桌面：Windows / macOS / Linux 都走对应本机后端，
  // 不分平台地让右侧「远程桌面」面板显示本机画面；只有 SSH 远端工作区才连远端桌面。
  if (process.platform === "darwin") {
    return createMacLocalBackend({
      inputInjector: ctx.computerInputControl?.invoke.bind(ctx.computerInputControl),
    });
  }
  if (process.platform === "linux") return createLinuxLocalBackend();
  return getComputerBackend();
}

function isRemoteBot(ctx: Ctx, botId: string): boolean {
  return ctx.states.get(botId)?.profile?.workspaceEnv === "remote";
}

function remoteConnectionIdOf(ctx: Ctx, botId: string): string | undefined {
  const profile = ctx.states.get(botId)?.profile;
  return profile?.workspaceEnv === "remote" ? profile.workspaceConnectionId : undefined;
}

/**
 * 电脑操作：/computer 批准、急停恢复、状态与自检，以及模型改模式写回全局设置。
 * 批准状态按 Bot 保存在内存中（重启后需重新批准）；急停标记与提示条进程状态
 * 由对应后端维护（本机 Windows 在系统临时目录；远端 Linux 在远端 /tmp/hl-computer）。
 */
export const computerApi = {
  /** 清除远程桌面能力探测缓存；设置、急停、/computer 改变环境状态时调用 */
  computerResetProbeCache(this: Ctx, botId?: string): void {
    if (!botId) {
      this.computerProbeCache.clear();
      return;
    }
    const prefix = botId + "|";
    for (const key of [...this.computerProbeCache.keys()]) {
      if (key.startsWith(prefix)) this.computerProbeCache.delete(key);
    }
  },

  async computerStatusView(this: Ctx, botId: string = DEFAULT_BOT_ID): Promise<ComputerStatusView> {
    const remote = isRemoteBot(this, botId);
    const connectionId = remoteConnectionIdOf(this, botId);
    const backend = backendForBot(this, botId);
    const base = {
      mode: this.computerSettings.mode,
      toolMode: this.computerSettings.toolMode,
      approved: this.computerApprovals.has(botId),
      ...(remote
        ? {
            target: "remote" as const,
            ...(connectionId ? { remoteConnectionId: connectionId } : {}),
          }
        : { target: "local" as const }),
    };
    try {
      const [stopped, reason, guard] = await Promise.all([
        backend.isStopped(),
        backend.stopReason(),
        backend.guardState(),
      ]);
      return {
        supported: backend.supported,
        platform: backend.platform,
        ...base,
        stopped,
        ...(reason ? { stopReason: reason } : {}),
        guardRunning: guard.running,
        ...(typeof guard.sessionLocked === "boolean"
          ? { sessionLocked: guard.sessionLocked }
          : {}),
      };
    } catch (error) {
      return {
        supported: false,
        platform: backend.platform,
        ...base,
        stopped: false,
        guardRunning: false,
        error: errorMessage(error),
      };
    }
  },

  /**
   * /computer 命令：手动批准模式下批准 / 撤销当前 Bot。
   * 急停标记存在且已批准时按一次表示「恢复」而不是撤销，避免用户连按两次。
   */
  async computerCommand(this: Ctx, botId: string = DEFAULT_BOT_ID): Promise<ComputerCommandResult> {
    if (!this.states.has(botId)) {
      throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    }
    if (this.computerSettings.mode === "disabled") {
      return {
        approved: false,
        resumed: false,
        message: "电脑操作当前为禁用模式：请先在「全局设置 → 电脑操作」启用并选择模式，再使用 /computer 批准。",
      };
    }
    this.computerResetProbeCache(botId);
    const backend = backendForBot(this, botId);
    try {
      const wasStopped = await backend.isStopped();
      const wasApproved = this.computerApprovals.has(botId);
      if (wasStopped && wasApproved) {
        await backend.clearStop();
        return {
          approved: true,
          resumed: true,
          message: "已清除急停标记，电脑操作已恢复（该 Bot 保持批准状态）。",
        };
      }
      if (wasApproved) {
        this.computerApprovals.delete(botId);
        return {
          approved: false,
          resumed: false,
          message: "已撤销该 Bot 的电脑操作批准，后续有副作用的调用会被拒绝。",
        };
      }
      this.computerApprovals.add(botId);
      await backend.clearStop();
      return {
        approved: true,
        resumed: false,
        message: isRemoteBot(this, botId)
          ? "已批准：该 Bot 可使用 computer_* 工具操作其远端 Linux 桌面；手动批准模式下后续轮次持续生效，再输入一次 /computer 可撤销。"
          : "已批准：该 Bot 可使用 computer_* 工具；手动批准模式下后续轮次持续生效，再输入一次 /computer 可撤销。",
      };
    } catch (error) {
      throw new HttpError(502, "COMPUTER_FAILED", errorMessage(error));
    }
  },

  /** 清除急停标记（设置页 / 任意 Bot），不改变批准状态 */
  async computerClearStop(this: Ctx, botId: string = DEFAULT_BOT_ID): Promise<ComputerStatusView> {
    const backend = backendForBot(this, botId);
    try {
      await backend.clearStop();
    } catch (error) {
      throw new HttpError(502, "COMPUTER_FAILED", errorMessage(error));
    }
    this.computerResetProbeCache(botId);
    return await this.computerStatusView(botId);
  },

  /** 环境自检：本机 Windows 或远端 Linux 桌面（按 botId 的工作区目标） */
  async computerDoctor(
    this: Ctx,
    botId: string = DEFAULT_BOT_ID,
    options: { lightweight?: boolean } = {},
  ): Promise<ComputerDoctorView> {
    const backend = backendForBot(this, botId);
    try {
      return await probeComputer({
        backend,
        config: this.computerSettings,
        ...(options.lightweight ? { lightweight: true } : {}),
      });
    } catch (error) {
      return {
        supported: backend.supported,
        platform: backend.platform,
        target: backend.target ?? "local",
        stopped: false,
        guardRunning: false,
        mode: this.computerSettings.mode,
        toolMode: this.computerSettings.toolMode,
        stopHotkey: this.computerSettings.stopHotkey,
        error: errorMessage(error),
      };
    }
  },

  /**
   * 右侧远程桌面面板连接前的能力检测：先自检目标环境，再决定能否显示画面 / 接管输入。
   * 返回 supported=false 时前端只展示原因，不建立画面连接或接管会话。
   * 最近 15 秒内的自检结果会短路复用（远端 SSH 自检较慢），点击「重新检测」时传 refresh=true。
   */
  async computerLiveCapability(
    this: Ctx,
    botId: string = DEFAULT_BOT_ID,
    options: { refresh?: boolean; allowStale?: boolean } = {},
  ): Promise<ComputerLiveCapability> {
    if (!this.states.has(botId)) throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    const remote = isRemoteBot(this, botId);
    const connectionId = remoteConnectionIdOf(this, botId);
    const cacheKey = `${botId}|${remote ? "remote" : "local"}|${connectionId ?? ""}`;
    const cached = options.refresh ? undefined : this.computerProbeCache.get(cacheKey);
    let doctor: ComputerDoctorView;
    if (cached && (options.allowStale || Date.now() - cached.at < LIVE_PROBE_TTL_MS)) {
      doctor = cached.doctor;
    } else {
      // 面板只需采集/输入能力，跳过 AT-SPI 与前台窗口探测（远端可省下 1 秒以上）
      doctor = await this.computerDoctor(botId, { lightweight: true });
      this.computerProbeCache.set(cacheKey, { at: Date.now(), doctor });
    }
    // 本机急停标记是本地文件，直接读最新值；远端锁屏/急停状态沿用最近一次自检，
    // 远端实时流自身也会逐条输入检查急停与锁屏，不会因为缓存放行输入。
    let stopped = doctor.stopped;
    let stopReason = doctor.stopReason;
    if (!remote) {
      try {
        const backend = backendForBot(this, botId);
        stopped = await backend.isStopped();
        stopReason = stopped ? ((await backend.stopReason()) ?? undefined) : undefined;
      } catch {
        // 读取失败时退回自检结果
      }
    }
    const base = {
      platform: doctor.platform,
      target: doctor.target ?? "local",
      targetLabel:
        doctor.target === "remote"
          ? "远端 Linux 桌面"
          : doctor.platform === "darwin"
            ? "本机 macOS 桌面"
            : doctor.platform === "linux"
              ? "本机 Linux 桌面"
              : "本机 Windows 桌面",
      mode: this.computerSettings.mode,
      stopped,
      ...(doctor.sessionLocked !== undefined ? { sessionLocked: doctor.sessionLocked } : {}),
      ...(stopReason ? { stopReason } : {}),
      ...(doctor.videoCodecs && doctor.videoCodecs.length > 0
        ? { videoCodecs: doctor.videoCodecs }
        : {}),
    };
    if (doctor.error || !doctor.supported) {
      return {
        ...base,
        supported: false,
        canView: false,
        canInput: false,
        reason: doctor.error ?? "当前目标不支持电脑操作",
      };
    }
    if (this.computerSettings.mode === "disabled") {
      return {
        ...base,
        supported: false,
        canView: false,
        canInput: false,
        reason: "电脑操作当前为禁用模式：请先在「全局设置 → 电脑操作」启用后再连接。",
      };
    }
    if (doctor.capture !== true) {
      return {
        ...base,
        supported: false,
        canView: false,
        canInput: false,
        reason: doctor.captureError ?? "当前目标不支持实时截图",
      };
    }
    let inputReason: string | undefined;
    if (doctor.input !== true) {
      inputReason = "当前目标缺少键鼠注入能力，只能查看画面。";
    } else if (this.computerSettings.mode === "readonly") {
      inputReason = "当前为只读模式，请切换到手动批准或自动模式后再接管。";
    } else if (stopped) {
      inputReason = "电脑操作已急停：请先清除急停或输入 /computer 恢复。";
    } else if (doctor.sessionLocked === true) {
      inputReason = "远端桌面已锁屏：请先在远端解锁后再接管。";
    }
    return {
      ...base,
      supported: true,
      canView: true,
      canInput: inputReason === undefined,
      ...(inputReason ? { reason: inputReason } : {}),
    };
  },

  /**
   * 打开一个 WebSocket 用的常驻实时桌面会话：后端持续推送画面帧，输入经同一会话立即生效。
   * 会话生命周期由调用方负责 close；输入门禁每条都会重新校验模式、接管有效期与急停状态。
   */
  async computerLiveSession(
    this: Ctx,
    botId: string = DEFAULT_BOT_ID,
    config: Partial<ComputerLiveConfig> = {},
    handlers: ComputerLiveSessionSink = { onFrame() {}, onError() {}, onClose() {} },
  ): Promise<ComputerLiveSessionHandle> {
    if (!this.states.has(botId)) throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    if (this.computerSettings.mode === "disabled") {
      throw new HttpError(403, "COMPUTER_DISABLED", "电脑操作已禁用，无法打开实时画面");
    }
    const backend = backendForBot(this, botId);
    const openLiveStream = backend.openLiveStream?.bind(backend);
    if (!openLiveStream) {
      throw new HttpError(422, "COMPUTER_UNSUPPORTED", "当前目标不支持实时画面流");
    }
    const remote = backend.target === "remote";
    let current = normalizeLiveConfig(config);
    let closed = false;
    let remoteStopped = false;
    let stopTimer: NodeJS.Timeout | undefined;
    const cleanup = (): void => {
      if (stopTimer) {
        clearInterval(stopTimer);
        stopTimer = undefined;
      }
    };
    let stream: ComputerLiveStream;
    try {
      stream = await openLiveStream(current, {
        onFrame: (frame) => {
          if (!closed) handlers.onFrame(frame);
        },
        onError: (error) => {
          if (!closed) handlers.onError(error.message);
        },
        onClose: () => {
          if (closed) return;
          closed = true;
          cleanup();
          handlers.onClose();
        },
      });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, "COMPUTER_FAILED", errorMessage(error));
    }
    if (remote) {
      const checkStopped = async (): Promise<void> => {
        if (closed) return;
        try {
          if (await backend.isStopped()) {
            remoteStopped = true;
            this.computerTakeovers.delete(botId);
            this.computerResetProbeCache(botId);
            handlers.onError("电脑操作已急停，接管已自动释放");
          }
        } catch {
          // 远端状态查询失败不打断画面
        }
      };
      stopTimer = setInterval(() => void checkStopped(), 1500);
      stopTimer.unref?.();
    }
    return {
      input: (event) => {
        if (closed) return { ok: false, message: "实时画面连接已断开" };
        const mode = this.computerSettings.mode;
        if (mode === "disabled" || mode === "readonly") {
          return { ok: false, message: "当前模式不允许输入操作" };
        }
        if (!hasActiveTakeover(this, botId)) {
          return { ok: false, message: "接管会话已过期或尚未开启，请重新点击「接管桌面」" };
        }
        if (remote) {
          if (remoteStopped) {
            this.computerTakeovers.delete(botId);
            return { ok: false, message: "电脑操作已急停，接管已自动释放" };
          }
        } else if (isComputerStopped(backend.stateDir)) {
          this.computerTakeovers.delete(botId);
          this.computerResetProbeCache(botId);
          return { ok: false, message: "电脑操作已急停，接管已自动释放" };
        }
        try {
          stream.sendInput(event);
          return { ok: true };
        } catch (error) {
          if (error instanceof InputError) return { ok: false, message: error.message };
          return { ok: false, message: errorMessage(error) };
        }
      },
      setClipboard: (text) => {
        if (closed) return;
        const mode = this.computerSettings.mode;
        if (mode === "disabled" || mode === "readonly") return;
        if (!hasActiveTakeover(this, botId)) return;
        if (typeof text !== "string" || text.length > 65_536) return;
        try {
          stream.setClipboard?.(text);
        } catch {
          // 流可能已结束
        }
      },
      configure: (next) => {
        if (closed) return;
        try {
          current = normalizeLiveConfig({ ...current, ...next }, current);
          stream.configure(next);
        } catch {
          // 配置非法时保持原值
        }
      },
      close: () => {
        if (closed) return;
        closed = true;
        cleanup();
        try {
          stream.close();
        } catch {
          // 进程/流可能已经结束
        }
      },
    };
  },

  /** 拉取一帧实时画面；图片走二进制响应，元信息放在响应头里。 */
  async computerFrame(
    this: Ctx,
    botId: string = DEFAULT_BOT_ID,
    scale = 0.5,
  ): Promise<{ data: Buffer; meta: ComputerFrameMeta }> {
    if (!this.states.has(botId)) throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    if (this.computerSettings.mode === "disabled") {
      throw new HttpError(403, "COMPUTER_DISABLED", "电脑操作已禁用，无法读取桌面画面");
    }
    try {
      return await captureComputerFrame({
        backend: backendForBot(this, botId),
        scale,
        format: "jpeg",
      });
    } catch (error) {
      throw new HttpError(502, "COMPUTER_FAILED", errorMessage(error));
    }
  },

  /** 用户手动开启 / 释放桌面接管；服务端强制校验环境与模式。 */
  async computerTakeover(
    this: Ctx,
    botId: string = DEFAULT_BOT_ID,
    active: boolean,
  ): Promise<ComputerTakeoverStatus> {
    if (!this.states.has(botId)) throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    if (!active) {
      this.computerTakeovers.delete(botId);
      return { active: false, message: "已释放桌面接管。" };
    }
    const capability = await this.computerLiveCapability(botId);
    if (!capability.supported) {
      throw new HttpError(422, "COMPUTER_UNSUPPORTED", capability.reason ?? "当前环境不支持远程桌面");
    }
    if (!capability.canInput) {
      throw new HttpError(403, "COMPUTER_FORBIDDEN", capability.reason ?? "当前不允许接管桌面");
    }
    const expiresAt = Date.now() + TAKEOVER_TTL_MS;
    this.computerTakeovers.set(botId, expiresAt);
    return {
      active: true,
      expiresAt,
      message: "已接管桌面：你的鼠标和键盘操作将发送到目标桌面，15 分钟后自动释放。",
    };
  },

  /** 转发用户在远程桌面面板里的输入事件；必须先开启接管会话。 */
  async computerInput(
    this: Ctx,
    botId: string = DEFAULT_BOT_ID,
    event: ComputerInputEvent,
  ): Promise<{ ok: true }> {
    if (!this.states.has(botId)) throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    if (!hasActiveTakeover(this, botId)) {
      throw new HttpError(403, "COMPUTER_FORBIDDEN", "接管会话已过期或尚未开启，请重新点击「接管桌面」");
    }
    if (this.computerSettings.mode === "disabled" || this.computerSettings.mode === "readonly") {
      throw new HttpError(403, "COMPUTER_READONLY", "当前模式不允许输入操作");
    }
    let mapped: ReturnType<typeof computerInputPayload>;
    try {
      mapped = computerInputPayload(event, this.computerSettings);
    } catch (error) {
      if (error instanceof InputError) {
        throw new HttpError(422, "INVALID_INPUT", error.message);
      }
      throw error;
    }
    const backend = backendForBot(this, botId);
    if (await backend.isStopped()) {
      this.computerTakeovers.delete(botId);
      throw new HttpError(409, "COMPUTER_STOPPED", "电脑操作已急停，接管已自动释放");
    }
    try {
      await backend.runPs(mapped.script, mapped.payload, { timeoutMs: 15_000 });
      return { ok: true };
    } catch (error) {
      throw new HttpError(502, "COMPUTER_FAILED", errorMessage(error));
    }
  },

  /** 模型通过 computer_set_mode 修改运行模式：写回全局设置并重建受影响的运行时 */
  async computerSetMode(this: Ctx, mode: ComputerUseMode): Promise<void> {
    if (!COMPUTER_MODES.includes(mode)) {
      throw new HttpError(422, "INVALID_INPUT", "computer.mode must be disabled, readonly, dry-run, guide, background, manual or auto");
    }
    if (this.computerSettings.mode === mode) return;
    this.computerSettings = { ...this.computerSettings, mode };
    this.computerResetProbeCache();
    await this.settings.save({
      schemaVersion: 2,
      models: this.models,
      model: this.model,
      fallbackModel: this.fallbackModel,
      fastModel: this.fastModel,
      defaultMaxSteps: this.defaults.maxSteps,
      defaultMaxToolCalls: this.defaults.maxToolCalls,
      defaultWorkspace: this.defaults.workspace,
      defaultWorkspaceEnv: this.defaults.workspaceEnv,
      remoteConnections: this.remoteRegistry().toPersisted(),
      hostName: this.defaults.hostName,
      uiFontSize: this.defaults.uiFontSize,
      uiTheme: this.defaults.uiTheme,
      computer: this.computerSettings,
      voice: this.voiceSettings,
      runtime: this.runtimeSettings,
    });
    this.rebuildChangedRuntimes();
  },
};

export type ComputerApi = {
  [K in keyof typeof computerApi]: (...args: Parameters<(typeof computerApi)[K]>) => ReturnType<
    (typeof computerApi)[K]
  >;
};
