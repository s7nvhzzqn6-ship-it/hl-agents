
/** 从 index.ts 拆出的automation 契约（纯类型/运行时值按域分组）。 */

import type { BotOptionView } from "./_bot.ts";

export interface InboxView {
  entries: InboxEntryView[];
  unread: Record<string, number>;
  unreadTotal: number;
}

/** 收件箱条目来源类型：区分后台通知、定时任务、子 Bot 汇报、失败与主动建议 */
export type InboxEntrySource =
  | "notice"
  | "scheduled"
  | "delegation"
  | "proactive"
  | "failure"
  | "reply"
  | "question";

export interface InboxEntryView {
  id: string;
  botId: string;
  botName?: string;
  type: "reply" | "question" | "failure" | "notice";
  title: string;
  /** 通知正文（完整内容，收件箱详情弹窗与桌面通知都会展示） */
  detail?: string;
  /** 真实来源名称（例如上报的子 Bot 名或任务名）；缺省时用 botName */
  sourceName?: string;
  /** 来源类型，用于收件箱详情展示与筛选 */
  sourceType?: InboxEntrySource;
  /** 定时任务名称（sourceType = scheduled 时） */
  taskName?: string;
  turnId?: string;
  /** 主动建议 id；有值时收件箱卡片展示采纳/忽略操作 */
  suggestionId?: string;
  createdAt: number;
  read: boolean;
}

export type ProactiveChannelType = "inbox" | "windows" | "connector";

export interface ProactiveChannelView {
  type: ProactiveChannelType;
  /** connector 通道的连接器 id 与工具名 */
  connectorId?: string;
  tool?: string;
  /** 展示用名称，内置通道可省略 */
  label?: string;
  /** 连接器工具固定输入；title/message 由主动建议注入 */
  input?: Record<string, string>;
  /** 需要从保险库解析的字段名，值必须是 vault:// 引用 */
  secrets?: string[];
}

export interface ProactiveConfigView {
  enabled: boolean;
  /** 两次主动思考的最小间隔（分钟）；0 表示不冷却 */
  intervalMinutes: number;
  /** 每日最多产生多少条建议；-1 表示不限 */
  maxPerDay: number;
  /** 通知方式，可多选；邮件与未来 IM 都是 connector 通道 */
  channels: ProactiveChannelView[];
  /** 外环思考使用的模型名；空字符串表示跟随全局默认模型 */
  model: string;
}

export interface ProactiveBudgetView {
  date: string;
  calls: number;
  tokens: number;
  callLimit: number;
}

export interface ProactiveSuggestionView {
  id: string;
  botId: string;
  title: string;
  detail: string;
  reason: string;
  confidence: "high" | "medium" | "low";
  source: "session" | "learning" | "knowledge" | "skill" | "bot" | "self";
  status: "pending" | "accepted" | "dismissed";
  /** 采纳后交给 Bot 的输入；无可执行动作时为空 */
  prompt?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ProactiveView {
  config: ProactiveConfigView;
  budget: ProactiveBudgetView;
  suggestions: ProactiveSuggestionView[];
}

export type ScheduleRepeat = "once" | "daily" | "weekly" | "cron";

/** 运行结果的通知通道；桌面由客户端处理，connector/skill 由宿主在终态派发 */
export type NotificationChannel =
  | { type: "desktop" }
  | {
      type: "connector";
      connectorId: string;
      tool: string;
      titleTemplate?: string;
      messageTemplate?: string;
      /** 模板化输入；secrets 中列出的字段值允许是 vault:// 引用 */
      input?: Record<string, string>;
      secrets?: string[];
    }
  | { type: "skill"; botId: string; skillName: string; promptTemplate: string };

export interface NotificationEvent {
  kind: "run.finished" | "workflow.finished" | "approval.requested" | "proactive.suggestion";
  title: string;
  message: string;
  status?: string;
  taskName?: string;
  workflowName?: string;
  stepLabel?: string;
  summary?: string;
  error?: string;
  createdAt: number;
}

export interface NotificationDeliveryView {
  channel: string;
  ok: boolean;
  at: number;
  error?: string;
}

/** 事件触发：文件变化或外部 webhook */
export type TaskTrigger =
  | {
      type: "file";
      /** 绝对路径，必须落在宿主工作区或显式白名单内 */
      paths: string[];
      events?: Array<"add" | "change" | "unlink">;
      debounceMs?: number;
    }
  | { type: "webhook"; description?: string };

/** 定时任务编辑入参；模型沿用所选 Bot，不由任务覆盖 */
export interface ScheduledTaskInput {
  name: string;
  /** 与 workflowId 二选一 */
  prompt?: string;
  /** 与 prompt 二选一；执行 prompt 时必填 */
  botId?: string;
  repeat: ScheduleRepeat;
  /** 本地时间 HH:mm；repeat !== "cron" 时必填 */
  time?: string;
  /** 5 段 cron 表达式（分 时 日 月 周），仅 repeat === "cron" 时有效 */
  cron?: string;
  /** 仅 weekly 有效 */
  weekday?: number;
  /** YYYY-MM-DD，省略表示长期有效 */
  endDate?: string;
  enabled?: boolean;
  /** 事件触发存在时不按时间调度；null 表示显式清除触发器 */
  trigger?: TaskTrigger | null;
  /** 目标为工作流时替代 prompt */
  workflowId?: string;
  notifications?: NotificationChannel[];
  /** 静默运行：结果只写入运行记录，不在对话窗口显示；默认 false */
  silent?: boolean;
}

export interface ScheduledTaskView extends ScheduledTaskInput {
  id: string;
  enabled: boolean;
  nextRunAt: number;
  lastRunAt?: number;
  lastTriggeredAt?: number;
  createdAt: number;
  updatedAt: number;
  /** webhook token 哈希，仅用于校验；明文不落盘 */
  webhookTokenHash?: string;
  /** 仅创建/轮换响应返回一次，不持久化 */
  webhookToken?: string;
}

export type ScheduledTaskRunStatus = "running" | "succeeded" | "failed" | "interrupted" | "missed";

export interface ScheduledTaskRunView {
  id: string;
  taskId: string;
  taskName: string;
  botId: string;
  scheduledAt: number;
  startedAt: number;
  endedAt?: number;
  status: ScheduledTaskRunStatus;
  /** 目标 Bot 的 Turn id */
  turnId?: string;
  summary?: string;
  error?: string;
  /** 宿主休眠/离线后补跑时，实际启动时间比计划时间晚多少毫秒 */
  delayedByMs?: number;
  trigger?: { kind: "file" | "webhook"; summary: string; at: number };
  workflowRunId?: string;
  notifications?: NotificationDeliveryView[];
}

/** 工作流：拓扑固定的处理流程，Bot 只是其中一种步骤 */
export type WorkflowStepStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "skipped"
  | "waiting_approval"
  | "waiting"
  | "interrupted";

export type WorkflowStep =
  | {
      id: string;
      label?: string;
      type: "agent";
      botId: string;
      prompt: string;
      outputKey?: string;
    }
  | {
      id: string;
      label?: string;
      type: "condition";
      expression: string;
      onTrue: string;
      onFalse: string;
    }
  | {
      id: string;
      label?: string;
      type: "approval";
      title: string;
      timeoutMs?: number;
      onReject: "abort" | string;
    }
  | {
      id: string;
      label?: string;
      type: "notify";
      message: string;
      channels: NotificationChannel[];
    }
  | {
      id: string;
      label?: string;
      type: "wait";
      durationMs?: number;
      untilCron?: string;
    };

export interface WorkflowDefinition {
  id: string;
  name: string;
  /** 创建时所在的 Bot；Bot 步骤默认继承此 Bot。旧数据可能缺失。 */
  botId?: string;
  steps: WorkflowStep[];
  enabled: boolean;
  draft: boolean;
  notifications?: NotificationChannel[];
  createdAt: number;
  updatedAt: number;
}

export interface WorkflowStepRecord {
  stepId: string;
  label: string;
  status: WorkflowStepStatus;
  startedAt?: number;
  endedAt?: number;
  summary?: string;
  error?: string;
  branch?: string;
  approvalId?: string;
}

export type WorkflowRunStatus =
  | "running"
  | "waiting_approval"
  | "waiting"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "cancelled";

export interface WorkflowRunView {
  id: string;
  workflowId: string;
  workflowName: string;
  /** 运行开始时复制的定义；编辑定义不影响在途实例 */
  definitionSnapshot: WorkflowDefinition;
  status: WorkflowRunStatus;
  currentStepId?: string;
  stepRecords: WorkflowStepRecord[];
  context: Record<string, unknown>;
  pendingApprovalId?: string;
  resumeAt?: number;
  startedAt: number;
  endedAt?: number;
  error?: string;
  trigger?: { kind: string; summary: string; at: number };
}

export interface WorkflowsView {
  workflows: WorkflowDefinition[];
  runs: WorkflowRunView[];
  bots: BotOptionView[];
  workspace?: string;
}

/** 定时任务可选的 Bot */
export interface ScheduledTasksView {
  tasks: ScheduledTaskView[];
  runs: ScheduledTaskRunView[];
  bots: BotOptionView[];
}

/** 长期记忆：按键事实（当前状态，可撤销） */
