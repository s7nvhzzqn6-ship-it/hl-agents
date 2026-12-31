import type { RunEvent } from "@hl/agent-core";
import type { Usage } from "@hl/ai";
import type { EventOrigin } from "./envelope.ts";

/** 从 index.ts 拆出的event 契约（纯类型/运行时值按域分组）。 */

import type { UiFontSize, UiTheme } from "./_workspace.ts";
import type { ContextUsageView, ConversationMeta } from "./_common.ts";
import type { AttachmentView, MessageView, PlanView, TurnStatus, TurnView } from "./_conversation.ts";
import type { RoomApprovalView, RoomNoticeView, RoomRootView, RoomSummary } from "./_room.ts";
import type { PluginRuntimeStatus } from "./plugin.ts";

export interface WebMeta {
  apiVersion: number;
  uiFontSize?: UiFontSize;
  uiTheme?: UiTheme;
  model: string;
  /** 当前 Host 是否配置了 Gateway 统一账号；本地匿名模式为 false，界面不展示任何 Gateway 功能 */
  gatewayMode?: boolean;
  /** 自动摘要阈值（字符数），输入框的模型面板里展示 */
  maxContextChars?: number;
  host: {
    id: string;
    name: string;
    version: string;
    os: string;
    publicUrl?: string;
  };
  /** 桌面控制权限：Gateway 模式下只有 desktopControlUserId 可使用桌面/终端/语音/浏览器 */
  desktopControl?: {
    allowed: boolean;
    desktopControlUserId?: string;
  };
  tools: Array<{ name: string; risk: string; description?: string }>;
}

export type ServerEvent =
  /** 会话上下文预算用量实时更新（不改变对话内容，仅刷新输入框上下文百分比） */
  | { type: "context.usage"; contextUsage: ContextUsageView; seq: number }
  | {
      type: "conversation";
      conversation: ConversationMeta;
      activeTurn: TurnView | null;
      activeTurns?: TurnView[];
      lastSeq: number;
      /** 服务端回放窗口最小 seq；客户端游标落后于此说明事件已截断，需要全量同步 */
      oldestSeq?: number;
      epoch: string;
    }
  | {
      type: "turn.start";
      turnId: string;
      clientTurnId: string;
      userContent: string;
      /** 给用户看的输入摘要（内部唤醒/审批回执等回合使用） */
      displayInput?: string;
      userAttachments?: AttachmentView[];
      /** 已接收但尚未开始执行；界面显示独立的排队任务块 */
      queued?: boolean;
      /** 静默 Turn；客户端跳过，不创建对话任务块 */
      silent?: boolean;
      /** @ 委托产生的影子 Turn；值为目标 Bot id，客户端不应把它当成来源会话的 activeTurn */
      forwardedTo?: string;
      /** 目标 Bot 执行的委派轮：来源 Bot id 与精简任务/显式补充 */
      forwardedBy?: string;
      forwardedTask?: string;
      forwardedContext?: string;
      /** 输入通道：语音通话产生的回合带 voice */
      channel?: "voice";
      /** 语音通话 id */
      voiceCallId?: string;
      ts: number;
      seq: number;
    }
  | { type: "run"; turnId: string; event: RunEvent; seq: number; origin?: EventOrigin }
  | {
      type: "turn.end";
      turnId: string;
      status: TurnStatus;
      /** 轮次结束时收尾后的计划快照；旧客户端忽略 */
      plan?: PlanView;
      usage?: Usage;
      cost?: number | null;
      errorCode?: string;
      seq: number;
    }
  | {
      type: "steer";
      turnId: string;
      message: MessageView;
      seq: number;
    }
  /** 编辑/重新生成：该 Turn 及其之后的 Turn 已从当前上下文移除 */
  | { type: "turn.replaced"; turnId: string; seq: number };

export interface StartTurnResult {
  turnId: string;
  reused?: boolean;
  /** 消息已插入正在运行的 Turn，不新建 Turn */
  steered?: boolean;
  /** 已接收但排队等待前一轮结束；界面显示独立任务块 */
  queued?: boolean;
  /** 消息里 @ 了其他 Bot 时，实际接收消息的 Bot id */
  deliveredTo?: string;
  /** 远端调用失败/超时：已作为失败 turn 落盘，前端据此清理 pending 块而不弹窗 */
  failed?: boolean;
}

/** host 级事件（/api/events，W2a）：多标签页同步，不传 transcript */
export type HostEvent =
  | {
      type: "bot.changed";
      id: string;
      action:
        | "created"
        | "updated"
        | "turn.started"
        | "turn.ended"
        | "phase"
        | "conversation.reset";
    }
  | { type: "inbox.changed"; id: string; action: "appended" | "read" }
  | {
      type: "proactive.changed";
      id: string;
      action: "created" | "accepted" | "dismissed" | "config";
    }
  | {
      type: "proactive.notification";
      botId: string;
      title: string;
      message: string;
      createdAt: number;
    }
  | { type: "work.changed"; id: string; action: string }
  | {
      type: "code_agent.update";
      botId: string;
      taskId: string;
      update: Record<string, unknown>;
    }
  | {
      type: "code_agent.install";
      provider: string;
      phase: string;
      message?: string;
      version?: string;
    }
  | {
      type: "code_agent.attach_event";
      botId: string;
      sessionId: string;
      event: Record<string, unknown>;
    }
  | {
      type: "proposal.changed";
      id: string;
      action: "created" | "accepted" | "rejected";
    }
  | { type: "memory.changed"; botId: string; action: "changed" | "tidy" | "undone" }
  | {
      type: "vault.changed";
      id?: string;
      action: "created" | "updated" | "deleted" | "proposed" | "accepted" | "rejected";
    }
  | {
      type: "skill.changed";
      id?: string;
      action: "installed" | "updated" | "removed" | "toggled" | "refreshed";
    }
  | {
      type: "mcp.changed";
      id?: string;
      action: "created" | "updated" | "removed" | "toggled" | "restarted" | "refreshed";
    }
  | {
      type: "connector.changed";
      id?: string;
      action: "enabled" | "disabled" | "token" | "status";
    }
  | { type: "plugin.changed"; id?: string; action: "installed" | "removed" | "updated" | "refreshed" }
  | {
      type: "connector.notify";
      id: string;
      title: string;
      message: string;
      createdAt: string;
    }
  | {
      type: "scheduled.changed";
      id?: string;
      action:
        | "created"
        | "updated"
        | "deleted"
        | "toggled"
        | "triggered"
        | "run.started"
        | "run.finished";
    }
  | {
      type: "workflow.changed";
      id?: string;
      runId?: string;
      action:
        | "created"
        | "updated"
        | "deleted"
        | "toggled"
        | "run.started"
        | "run.finished"
        | "approval.requested"
        | "step.started";
    }
  | {
      type: "approval.requested";
      id: string;
      botId: string;
      tool: string;
      risk: string;
      input: string;
      createdAt: number;
      source?: "tool" | "workflow";
      title?: string;
      workflowRunId?: string;
      stepId?: string;
      context?: string;
      /** 群聊回合触发的审批：只属于对应房间，不串到私聊 */
      roomId?: string;
      turnId?: string;
      roomName?: string;
      nickname?: string;
    }
  | { type: "approval.resolved"; id: string; approved: boolean; roomId?: string; turnId?: string }
  | {
      type: "task.changed";
      botId: string;
      taskId: string;
      action: "created" | "updated" | "done" | "cancelled";
      at: number;
      roomId?: string;
      roomName?: string;
    }
  | { type: "room.changed"; roomId: string; ownerUserId?: string; room?: RoomSummary; action: "created" | "updated" | "deleted" | "summary" }
  | {
      type: "room.timeline";
      roomId: string;
      ownerUserId?: string;
      action: "post" | "turn" | "reply" | "notice" | "read" | "refresh" | "deleted";
      seq?: number;
      root?: RoomRootView;
      notice?: RoomNoticeView;
    }
  | {
      type: "room.turn.delta";
      roomId: string;
      ownerUserId?: string;
      rootPostId: string;
      turnId: string;
      botId: string;
      delta?: string;
      thinking?: string;
    }
  | {
      type: "room.approval";
      roomId: string;
      ownerUserId?: string;
      action: "requested" | "resolved";
      approval?: RoomApprovalView;
      approvalId?: string;
      approved?: boolean;
    }
  | {
      type: "matter.changed";
      id: string;
      action: "created" | "updated" | "deleted";
      botId?: string;
      version?: number;
    }
  | {
      type: "action.changed";
      id: string;
      action: "requested" | "resolved" | "executed" | "mode";
      botId?: string;
    }
  | {
      type: "bot.proposal.changed";
      id: string;
      action: "created" | "accepted" | "declined";
    }
  | {
      type: "profile.changed";
      botId?: string;
    }
  | {
      type: "plugin.event";
      pluginId: string;
      event: { type: string; payload: unknown };
    }
  | {
      type: "plugin.status";
      pluginId: string;
      status: PluginRuntimeStatus;
      error?: string;
    };

/** 远程访问信息（配对二维码/链接） */
export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    retryable?: boolean;
  };
}

export interface AuthBootstrap {
  code: string;
  expiresAt: number;
}

/** 记忆键空间；不约束文件系统 */
