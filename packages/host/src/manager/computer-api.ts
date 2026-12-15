import type { AppConfig } from "@hl/harness";
import {
  createRemoteLinuxBackend,
  getComputerBackend,
  probeComputer,
  type ComputerBackend,
} from "@hl/harness";
import type {
  ComputerCommandResult,
  ComputerDoctorView,
  ComputerStatusView,
  ComputerUseMode,
  ComputerUseSettingsView,
  WorkspaceEnvironment,
} from "@hl/protocol";
import { DEFAULT_BOT_ID } from "../bots.ts";
import type { ConversationState } from "../manager.ts";
import type { ModelEntry, SettingsStore } from "../settings.ts";
import { HttpError } from "./errors.ts";

interface Ctx {
  config: AppConfig;
  models: ModelEntry[];
  model: string;
  fallbackModel: string;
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
  computerApprovals: Set<string>;
  settings: SettingsStore;
  states: Map<string, ConversationState>;
  remoteRegistry(): import("../remote-registry.ts").RemoteRegistry;
  rebuildChangedRuntimes(): void;
  computerStatusView(botId?: string): Promise<ComputerStatusView>;
}

const COMPUTER_MODES: ComputerUseMode[] = ["disabled", "readonly", "manual", "auto"];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
    return await this.computerStatusView(botId);
  },

  /** 环境自检：本机 Windows 或远端 Linux 桌面（按 botId 的工作区目标） */
  async computerDoctor(this: Ctx, botId: string = DEFAULT_BOT_ID): Promise<ComputerDoctorView> {
    const backend = backendForBot(this, botId);
    try {
      return await probeComputer({ backend, config: this.computerSettings });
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

  /** 模型通过 computer_set_mode 修改运行模式：写回全局设置并重建受影响的运行时 */
  async computerSetMode(this: Ctx, mode: ComputerUseMode): Promise<void> {
    if (!COMPUTER_MODES.includes(mode)) {
      throw new HttpError(422, "INVALID_INPUT", "computer.mode must be disabled, readonly, manual or auto");
    }
    if (this.computerSettings.mode === mode) return;
    this.computerSettings = { ...this.computerSettings, mode };
    await this.settings.save({
      schemaVersion: 2,
      models: this.models,
      model: this.model,
      fallbackModel: this.fallbackModel,
      defaultMaxSteps: this.defaults.maxSteps,
      defaultMaxToolCalls: this.defaults.maxToolCalls,
      defaultWorkspace: this.defaults.workspace,
      defaultWorkspaceEnv: this.defaults.workspaceEnv,
      remoteConnections: this.remoteRegistry().toPersisted(),
      hostName: this.defaults.hostName,
      uiFontSize: this.defaults.uiFontSize,
      uiTheme: this.defaults.uiTheme,
      computer: this.computerSettings,
    });
    this.rebuildChangedRuntimes();
  },
};

export type ComputerApi = {
  [K in keyof typeof computerApi]: (...args: Parameters<(typeof computerApi)[K]>) => ReturnType<
    (typeof computerApi)[K]
  >;
};
