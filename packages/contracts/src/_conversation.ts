import type { Usage } from "@hl/ai";

/** 从 index.ts 拆出的conversation 契约（纯类型/运行时值按域分组）。 */

import type { DeliveryStatus } from "./_bot.ts";

export interface AttachmentView {
  id: string;
  /** 原始文件名（仅展示） */
  name: string;
  mime: string;
  size: number;
  /** workspace 相对路径，落在 .hl/uploads/ 下 */
  path: string;
}

export interface MessageView {
  id: string;
  role: "user" | "assistant";
  content: string;
  thinking?: string;
  attachments?: AttachmentView[];
  deliveryStatus?: DeliveryStatus;
  createdAt: number;
}

/** 工具结果里可结构化展示的列表数据；宿主与客户端共用，避免快照和实时流解析漂移 */
export interface ToolDataView {
  columns: string[];
  rows: string[][];
  total: number;
  truncated: boolean;
}

/**
 * 工具结果不再在聊天正文自动渲染成数据列表/大表格（所有工具统一关闭，保留函数做兼容）。
 */
export function showToolDataList(_toolName: string): boolean {
  return false;
}

/** 子代理（如 computer_task）内部执行的单步摘要：只保留输入摘要与输出预览 */
export interface ToolStepView {
  name: string;
  state: "running" | "done" | "error";
  summary?: string;
  preview?: string;
  errorCode?: string;
}

export interface ToolView {
  callId: string;
  name: string;
  state: "running" | "done" | "error";
  /** 所属 AI 请求轮次（1 起）；旧记录可能没有 */
  round?: number;
  /** skill_load 成功时加载的技能名；用于技能使用效果归因 */
  skill?: string;
  summary?: string;
  preview?: string;
  contentRef?: string;
  errorCode?: string;
  /** JSON 数组类工具结果（bug 单、清单等），供聊天内结构化列表直接渲染 */
  data?: ToolDataView;
  /** 子代理内部步骤（computer_task 等）；只做展示，不进入主 Bot 对话历史 */
  steps?: ToolStepView[];
}


/** 后台命令任务视图（统一后台任务面板使用） */
export interface BackgroundJobView {
  jobId: string;
  command: string;
  status: "running" | "done" | "failed";
  exitCode?: number;
  stopped?: boolean;
  notified: boolean;
  createdAt: number;
  environment: string;
}

/** 后台执行子代理视图（来自持久化的 running/终态记录） */
export interface BackgroundWorkerView {
  workerId: string;
  mode: string;
  tier: string;
  model: string;
  task: string;
  status: string;
  startedAt: string;
  updatedAt: string;
}

export interface BackgroundTasksView {
  jobs: BackgroundJobView[];
  workers: BackgroundWorkerView[];
}

/** 从工具 meta 解析子代理步骤快照；结构不合法时返回 undefined */
export interface TurnFileView {
  name: string;
  /** 工作区相对路径 */
  path: string;
  size?: number;
  /** 可直接点击的下载地址（相对宿主根路径） */
  url: string;
}

/** 本轮对工作区造成的改动（相对本轮开始前的基线） */
export interface TurnChangeFileView {
  path: string;
  status: "added" | "modified" | "deleted";
  /** 本轮新增行数；删除文件的增量可能为 0，看 status 判断 */
  added: number;
  removed: number;
}

export interface TurnChangeView {
  files: TurnChangeFileView[];
  added: number;
  removed: number;
  /** 改动过多时只保留前若干条 */
  truncated?: boolean;
}

export type TurnStatus = "running" | "done" | "interrupted" | "failed" | "aborted";

/** update_plan 工具名：工具注册、宿主白名单与客户端标签共用 */
export type PlanStepStatus = "pending" | "in_progress" | "done";

export interface PlanStepView {
  text: string;
  status: PlanStepStatus;
}

/** 复杂任务的分步计划；由 update_plan 工具写入，随 Turn 持久化 */
export interface PlanView {
  steps: PlanStepView[];
}

/**
 * 从工具 meta.plan 解析可展示的计划快照。
 * 服务端与客户端共用，避免两边对 status 的容错规则漂移；结构不合法时返回 undefined。
 */
export interface TurnView {
  id: string;
  botId: string;
  clientTurnId: string;
  status: TurnStatus;
  startedAt: number;
  endedAt?: number;
  usage?: Usage;
  /** 本轮按当前模型单价估算的费用；null 表示未配置单价，币种与设置页一致 */
  cost?: number | null;
  errorCode?: string;
  retryable?: boolean;
  /** 该 Turn 由 @ 提及转发给其他 Bot 执行；值为目标 Bot id */
  forwardedTo?: string;
  /** 该 Turn 来自其他 Bot 的 @ 委托；值为来源 Bot id */
  forwardedBy?: string;
  /** 委派轮的真实任务（去掉内部包装）；旧记录可能没有，界面/标题优先使用 */
  forwardedTask?: string;
  /** 委派轮来源 Bot 显式提供的补充说明（只读参考）；没有时不设置 */
  forwardedContext?: string;
  /** 内部 Turn；不写用户 Inbox、不出现在用户对话入口 */
  internal?: boolean;
  /** 静默 Turn（如开启了静默运行的定时任务）；结果只进运行记录，不在任何对话界面展示 */
  silent?: boolean;
  /** 自动通知 / 定时任务；UI 用紧凑卡片展示，不按普通对话轮次渲染 */
  kind?: "notice" | "scheduled";
  /** 绑定的事项（待跟进）；回答/唤醒/汇总等由事项触发的回合会带上 */
  matterId?: string;
  matterTitle?: string;
  matterKind?: "answer" | "wake" | "synthesis";
  /** 给用户看的输入摘要；系统/事项/审批唤醒回合的实际模型输入可能包含内部指令，界面优先展示它 */
  displayInput?: string;
  /** 输入通道：语音通话产生的回合带 voice，供对话页标识 */
  channel?: "voice";
  /** 语音通话 id（同一次通话内的多个回合共享） */
  voiceCallId?: string;
  /** 定时任务名称；kind="scheduled" 时展示 */
  taskName?: string;
  /** 本轮请求 AI 的轮数；旧记录可能只有 steps */
  rounds?: number;
  /** 本轮模型步数（历史字段，语义等同于 rounds）；用于学习和效率统计，旧记录可能没有 */
  steps?: number;
  /** 宿主为本轮选择的执行通道；用于统计/诊断，旧记录可能没有 */
  executionMode?: "direct" | "single_step_external" | "standard" | "complex";
  /** 运行中追加的插话；UI 在首个用户消息之后按时间顺序展示 */
  userMessages?: MessageView[];
  /** 已接收但排在前面 Turn 之后执行；界面显示独立卡片与「排队中」状态 */
  queued?: boolean;
  user: MessageView;
  assistant?: MessageView;
  tools: ToolView[];
  /** 本轮的分步计划；update_plan 每次调用覆盖最近一次快照 */
  plan?: PlanView;
  /** 本轮产出、可在页面上直接下载的文件（@ 委托结果会带上） */
  files?: TurnFileView[];
  /** 本轮对工作区的净改动；由宿主在本轮结束时与开始前的基线对比生成 */
  changes?: TurnChangeView;
}

/** Bot 的唯一持续线程；没有会话 id，也不存在多会话 */
export type SearchHitKind =
  | "conversation"
  | "memory"
  | "knowledge"
  | "scheduled"
  | "workflow"
  | "bot";

export interface SearchHit {
  kind: SearchHitKind;
  id: string;
  botId?: string;
  title: string;
  snippet: string;
  /** 右侧附加信息：Bot 名、状态、时间等 */
  meta?: string;
  /** 排序与展示用的时间戳 */
  at?: string | number;
}

export interface SearchView {
  query: string;
  hits: SearchHit[];
}

/** 模型供应商：都走 OpenAI 兼容协议，差别只在默认端点与思考参数 */
export interface TurnMetricView {
  at: number;
  botId: string;
  turnId: string;
  model: string;
  status: string;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  promptCacheMissTokens: number;
  cacheHitRatio: number;
  context: {
    system: number;
    tools: number;
    messages: number;
    used: number;
    limit: number;
  };
  messages: number;
  historyChars: number;
  toolCalls: number;
  toolSequence?: string[];
  steps?: number;
  errorCode?: string;
  httpStatus?: number;
  changes?: { files: number; added: number; removed: number };
  systemFingerprint?: string;
  toolsFingerprint?: string;
}
