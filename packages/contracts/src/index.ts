import type { RunEvent } from "@hl/agent-core";
import type { Usage } from "@hl/ai";

export type DeliveryStatus =
  | "streaming"
  | "provisional"
  | "pending"
  | "delivered"
  | "retrying"
  | "failed";

export type BotRuntime = "sleeping" | "running" | "waiting_input" | "error";
/** Bot 当前正在做的事；done/blocked 是完成展示态，由前端按 lastTurn 决定 */
export type BotPhase = "idle" | "thinking" | "working" | "waiting";
export type BotStatus = "active" | "paused" | "retired";
export type ConversationStatus = "idle" | "running" | "interrupted" | "failed";

export interface BotLastTurn {
  id: string;
  status: "done" | "failed" | "aborted" | "interrupted";
  endedAt: number;
  errorCode?: string;
}

export interface CurrentActivity {
  kind: "turn";
  id: string;
  title?: string;
}

/** 头像可选形状；与 GrokBot 渲染层的 TB_SHAPES 键保持一致 */
export const BOT_AVATAR_SHAPES = [
  "blob",
  "pebble",
  "bean",
  "squircle",
  "hex",
  "gem",
  "cloud",
  "teardrop",
  "leaf",
  "tablet",
  "capsule",
  "wedge",
  "arch",
  "circle",
] as const;

export type BotAvatarShape = (typeof BOT_AVATAR_SHAPES)[number];

/** 头像可选颜色；创建 Bot 时从中选择，宿主侧同白名单校验 */
export const BOT_AVATAR_COLORS = [
  "#111827",
  "#97683D",
  "#FF263C",
  "#FF6700",
  "#FFB000",
  "#00BCA6",
  "#2DD4BF",
  "#1084FE",
  "#6D5EF6",
  "#FF309B",
  "#6B7280",
] as const;

export type BotAvatarColor = (typeof BOT_AVATAR_COLORS)[number];

export interface BotAvatarStyle {
  shape: BotAvatarShape;
  color: BotAvatarColor;
}

export interface BotSummary {
  id: string;
  name: string;
  alias?: string;
  /** 自定义头像；旧 Bot 没有时前端按 id 哈希生成 */
  avatar?: BotAvatarStyle;
  purpose?: string;
  /** 侧栏展示分组；空表示未分组 */
  group?: string;
  status: BotStatus;
  runtime: BotRuntime;
  /** 当前活动态；done/blocked 不在这里，由客户端结合 lastTurn 展示 */
  phase: BotPhase;
  /** 最近一次已经结束的 Turn；用于完成/错误停止的展示 */
  lastTurn?: BotLastTurn;
  unread: number;
  currentActivity?: CurrentActivity;
  budgetUsage?: Usage;
  lastActiveAt: string;
  /** 调用 computer_* 时是否自动弹出远程桌面画面（只读观看） */
  autoOpenRemoteDesktop?: boolean;
}

export interface BotDetail extends BotSummary {
  model: string;
  workspace: string;
  configPath?: string | null;
  trust: "owner" | "trusted" | "known" | "external";
  tools: Array<{ name: string; risk: string; description?: string }>;
}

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

/** 子代理（如 computer_task）内部执行的单步摘要：只保留输入摘要与输出预览 */
export interface ToolStepView {
  name: string;
  state: "done" | "error";
  summary?: string;
  preview?: string;
  errorCode?: string;
}

export interface ToolView {
  callId: string;
  name: string;
  state: "running" | "done" | "error";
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

const TOOL_STEPS_MAX = 80;

/** 从工具 meta 解析子代理步骤快照；结构不合法时返回 undefined */
export function normalizeToolSteps(value: unknown): ToolStepView[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const steps: ToolStepView[] = [];
  for (const item of value.slice(0, TOOL_STEPS_MAX)) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!name) continue;
    const summary = typeof raw.summary === "string" ? raw.summary.trim().slice(0, 600) : "";
    const preview = typeof raw.preview === "string" ? raw.preview.trim().slice(0, 800) : "";
    const errorCode = typeof raw.errorCode === "string" ? raw.errorCode.trim().slice(0, 80) : "";
    steps.push({
      name,
      state: raw.state === "done" ? "done" : "error",
      ...(summary ? { summary } : {}),
      ...(preview ? { preview } : {}),
      ...(errorCode ? { errorCode } : {}),
    });
  }
  return steps.length > 0 ? steps : undefined;
}

/** 本轮产出的、可直接下载的工作区文件 */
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
export const PLAN_TOOL_NAME = "update_plan";

/** 电脑操作委派工具名：主模型只看到这一个工具，内部 computer_* 由专用子代理执行 */
export const COMPUTER_TASK_TOOL_NAME = "computer_task";

/** 计划步数与单步文本上限：工具校验与展示层解析共用，避免两边漂移 */
export const PLAN_MAX_STEPS = 12;
export const PLAN_MAX_STEP_CHARS = 200;

/**
 * 把域名、localhost 或完整 URL 规范化为可导航地址。
 * 桌面端内置浏览器明确支持本地开发服务预览；fetch 型工具另有私网检查。
 */
export function normalizeBrowserUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(value)) return `http://${value}`;
  try {
    const parsed = new URL(value);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.toString() : null;
  } catch {
    if (/^[^\s/?#]+\.[^\s/?#]+/.test(value)) return `https://${value}`;
    return null;
  }
}

/** 任务计划中的单步状态 */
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
export function normalizePlan(value: unknown): PlanView | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = (value as { steps?: unknown }).steps;
  if (!Array.isArray(raw)) return undefined;
  const steps: PlanStepView[] = [];
  for (const item of raw.slice(0, PLAN_MAX_STEPS)) {
    if (typeof item !== "object" || item === null) continue;
    const step = item as { text?: unknown; status?: unknown };
    const text = typeof step.text === "string" ? step.text.trim().slice(0, PLAN_MAX_STEP_CHARS) : "";
    if (!text) continue;
    steps.push({
      text,
      status: step.status === "done" || step.status === "in_progress" ? step.status : "pending",
    });
  }
  return steps.length > 0 ? { steps } : undefined;
}

/**
 * 轮次正常结束时把尚未确认的步骤统一收尾，避免界面长期停在 0/N。
 * 没有变化时返回 undefined，调用方据此跳过赋值与广播。
 */
export function finalizePlan(plan: PlanView | undefined): PlanView | undefined {
  if (!plan) return undefined;
  if (plan.steps.every((step) => step.status === "done")) return undefined;
  return { steps: plan.steps.map((step) => ({ text: step.text, status: "done" as const })) };
}

/**
 * 从 update_plan 的原始参数生成工具摘要；不属于该工具或参数不可用时返回 undefined。
 * 宿主与客户端共用，避免两处摘要规则漂移。
 */
export function summarizePlanArgs(name: string, args: string): string | undefined {
  if (name !== PLAN_TOOL_NAME) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const raw = (parsed as { steps?: unknown }).steps;
  if (!Array.isArray(raw)) return undefined;
  const steps = raw.slice(0, PLAN_MAX_STEPS);
  const at = (step: unknown, key: string): unknown =>
    typeof step === "object" && step !== null ? (step as Record<string, unknown>)[key] : undefined;
  const done = steps.filter((step) => at(step, "status") === "done").length;
  const current = steps.find((step) => at(step, "status") === "in_progress");
  const currentText = at(current, "text");
  if (typeof currentText === "string" && currentText.trim()) {
    return `${done}/${steps.length} 完成 · 进行中：${currentText.trim().slice(0, 60)}`;
  }
  return `${done}/${steps.length} 完成`;
}

/**
 * 从工具调用参数生成 UI 摘要。宿主落盘与客户端实时流共用同一份规则：
 * bash 保留原始换行（执行面板按命令行渲染），URL / 路径等适度放宽，
 * 避免「执行中看到的是截断单行、完成后看到的却是完整命令」的展示漂移。
 */
export function summarizeToolArgs(name: string, args: string): string {
  try {
    const parsed = JSON.parse(args) as Record<string, unknown>;
    if (name === "bash" && typeof parsed.command === "string") {
      return parsed.command.trim().slice(0, 800);
    }
    const planSummary = summarizePlanArgs(name, args);
    if (planSummary !== undefined) return planSummary;
    if (name === COMPUTER_TASK_TOOL_NAME && typeof parsed.goal === "string") {
      return parsed.goal.trim().slice(0, 300);
    }
    if (name.startsWith("computer_")) {
      const flat = (value: unknown, max = 160): string =>
        String(value).replace(/\s+/g, " ").trim().slice(0, max);
      if (name === "computer_batch" && Array.isArray(parsed.commands)) {
        return parsed.commands.map((item) => flat(item, 80)).join(" ; ").slice(0, 400);
      }
      if (typeof parsed.command === "string") return flat(parsed.command, 300);
      if (Array.isArray(parsed.keys)) return parsed.keys.map(String).join("+");
      if (typeof parsed.text === "string" && parsed.text.trim()) return `“${flat(parsed.text)}”`;
      if (typeof parsed.value === "string") return `“${flat(parsed.value)}”`;
      if (Array.isArray(parsed.coordinate)) {
        return `[${parsed.coordinate.map(String).join(", ")}]`;
      }
      if (typeof parsed.target === "string") return flat(parsed.target, 200);
      if (typeof parsed.handle === "number") return `#${parsed.handle}`;
      if (typeof parsed.ms === "number") return `等待 ${parsed.ms}ms`;
      if (typeof parsed.grep === "string") return `grep ${flat(parsed.grep)}`;
      if (typeof parsed.only === "string") return `only ${flat(parsed.only)}`;
      if (typeof parsed.direction === "string") return flat(parsed.direction);
      if (typeof parsed.path === "string") return flat(parsed.path, 200);
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string" && value.trim()) return `${key}: ${flat(value, 120)}`;
      }
    }
    if (typeof parsed.title === "string" && typeof parsed.message === "string") {
      return (parsed.title + "：" + parsed.message).trim().slice(0, 300);
    }
    for (const key of ["path", "query", "url", "name"]) {
      if (typeof parsed[key] === "string") return String(parsed[key]).trim().slice(0, 300);
    }
  } catch {
    return args.slice(0, 120);
  }
  return "";
}

/** 列表展示上限：避免把整份工具输出塞进快照，影响长对话加载速度 */
const TOOL_DATA_MAX_ROWS = 50;
const TOOL_DATA_MAX_COLS = 10;
const TOOL_DATA_MAX_CELL_CHARS = 120;
const TOOL_DATA_MAX_CONTENT_CHARS = 200_000;

const TOOL_DATA_LABELS: Record<string, string> = {
  id: "ID",
  bug_id: "ID",
  issue_id: "ID",
  key: "编号",
  title: "标题",
  name: "名称",
  subject: "标题",
  status: "状态",
  state: "状态",
  priority: "优先级",
  severity: "严重程度",
  assignee: "负责人",
  owner: "负责人",
  reporter: "报告人",
  created_at: "创建时间",
  createdAt: "创建时间",
  updated_at: "更新时间",
  updatedAt: "更新时间",
  description: "描述",
  summary: "摘要",
  tags: "标签",
  type: "类型",
};

function toolDataLabel(key: string): string {
  return TOOL_DATA_LABELS[key] ?? key.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * 运行期错误码的中文显示文案。宿主与前端共用同一份，保证对话正文和界面角标说法一致。
 * key 是实际 emit 过的错误码；未收录的码返回空串，由调用方决定兜底（保留原码便于排查）。
 */
export const ERROR_LABELS: Record<string, string> = {
  // 模型 / 回合级
  PROVIDER_ERROR: "模型服务异常",
  CONTENT_BLOCKED: "内容未通过安全审核",
  ABORTED: "已中止",
  INTERNAL: "内部错误",
  START_FAILED: "启动失败",
  FORWARD_FAILED: "委派转发失败",
  TIMEOUT: "执行超时",
  MAX_STEPS: "执行步数超限",
  TOOL_BUDGET: "工具调用次数超限",
  RATE_LIMITED: "请求过于频繁",
  HOST_CLOSING: "服务正在关闭",
  HOST_RESTARTED: "服务已重启",
  INVALID_INPUT: "输入无效",
  INVALID_ARGS: "参数无效",
  TURN_BUSY: "目标正忙",
  TURN_FAILED: "上一轮失败",
  TURN_INTERRUPTED: "上一轮被中断",
  TURN_NOT_FOUND: "任务不存在",
  TURN_NOT_REPLAYABLE: "该任务不可重跑",
  TURN_CLIENT_ID_CONFLICT: "请求重复",
  COMPACT_BUSY: "正在执行，暂不能压缩",
  STEER_ATTACHMENTS_UNSUPPORTED: "执行中暂不支持附件",
  EXIT_NONZERO: "命令执行失败",
  HTTP_STATUS: "网络请求失败",
  HTTP_REDIRECT: "请求被重定向",
  EMPTY_OUTPUT: "没有输出",
  EMPTY_RESULT: "执行手空转（无总结无改动）",
  // 工具 / 协作
  DELEGATE_FAILED: "委派失败",
  NOTIFY_FAILED: "通知发送失败",
  TOOL_DENIED: "工具调用被拒绝",
  HIDDEN_TOOL: "该工具不能直接调用",
  UNKNOWN_TOOL: "未知工具",
  NOT_FOUND: "未找到",
  NO_STATE: "会话状态不可用",
  EMPTY_PLAN: "没有待记录的内容",
  INVALID_CONTEXT_PLAN: "上下文计划无效",
  ADMIN_ERROR: "管理操作失败",
  DOWNLOAD_LINK_FAILED: "下载链接生成失败",
  KNOWLEDGE_FAILED: "知识库操作失败",
  MCP_ERROR: "MCP 调用失败",
  MCP_TOOL_ERROR: "MCP 工具执行失败",
  SKILL_AUTHOR_FAILED: "技能操作失败",
  SKILL_NOT_FOUND: "技能不存在",
  AUTH_REQUIRED: "需要认证",
  CONNECTOR_CALL_FAILED: "连接器调用失败",
  CONNECTOR_DISABLED: "连接器已禁用",
  CONNECTOR_NOT_FOUND: "连接器不存在",
  VAULT_DECRYPT_FAILED: "凭据解密失败",
  VAULT_FORBIDDEN: "无权访问凭据",
  VAULT_HOST_FORBIDDEN: "目标主机未获授权",
  VAULT_NOT_FOUND: "凭据不存在",
  // 电脑操作
  COMPUTER_DISABLED: "电脑操作已禁用",
  COMPUTER_READONLY: "电脑操作只读模式",
  COMPUTER_APPROVAL_REQUIRED: "需要批准电脑操作",
  COMPUTER_STOPPED: "电脑操作已急停",
  COMPUTER_UNSUPPORTED: "当前平台不支持电脑操作",
  COMPUTER_FAILED: "电脑操作失败",
  COMPUTER_INTERRUPTED: "电脑操作被用户接管",
  COMPUTER_TASK_ABORTED: "电脑操作子代理已中止",
};

/** 把错误码换成中文文案；未知码返回空串，让调用方保留原码便于排查。 */
export function errorLabelOf(code: string): string {
  return ERROR_LABELS[code] ?? "";
}

function toolDataText(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value.trim().slice(0, TOOL_DATA_MAX_CELL_CHARS) || "—";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value.map(toolDataText).join("、").slice(0, TOOL_DATA_MAX_CELL_CHARS) || "—";
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["title", "name", "label", "status", "id"]) {
      if (record[key] !== undefined) return toolDataText(record[key]);
    }
    try {
      return JSON.stringify(value).slice(0, TOOL_DATA_MAX_CELL_CHARS);
    } catch {
      return "—";
    }
  }
  return String(value).slice(0, TOOL_DATA_MAX_CELL_CHARS);
}

function toolDataArray(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ["data", "items", "bugs", "issues", "results", "rows", "records", "list"]) {
    if (Array.isArray(record[key])) return record[key] as unknown[];
  }
  for (const item of Object.values(record)) {
    if (Array.isArray(item)) return item;
  }
  return undefined;
}

/**
 * 把工具输出的 JSON 数组解析成可展示的表格数据。
 * 支持顶层数组，也支持 `{ data: [...] }` / `{ bugs: [...] }` 这类常见包装。
 */
export function parseToolData(content: string): ToolDataView | undefined {
  if (!content || content.length > TOOL_DATA_MAX_CONTENT_CHARS) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(content);
    if (!fenced) return undefined;
    try {
      parsed = JSON.parse(fenced[1] ?? "");
    } catch {
      return undefined;
    }
  }
  const rawRows = toolDataArray(parsed);
  if (!rawRows || rawRows.length === 0) return undefined;

  const objectRows = rawRows.filter(
    (row): row is Record<string, unknown> => !!row && typeof row === "object" && !Array.isArray(row),
  );
  let columns: string[];
  let rows: string[][];
  if (objectRows.length > 0) {
    const keys: string[] = [];
    for (const row of objectRows.slice(0, 20)) {
      for (const key of Object.keys(row)) {
        if (!keys.includes(key)) keys.push(key);
        if (keys.length >= TOOL_DATA_MAX_COLS) break;
      }
      if (keys.length >= TOOL_DATA_MAX_COLS) break;
    }
    if (keys.length === 0) return undefined;
    columns = keys.map(toolDataLabel);
    rows = rawRows.slice(0, TOOL_DATA_MAX_ROWS).map((row) => {
      const record = row && typeof row === "object" && !Array.isArray(row)
        ? (row as Record<string, unknown>)
        : {};
      return keys.map((key) => toolDataText(record[key]));
    });
  } else {
    const width = rawRows.reduce<number>(
      (max, row) => (Array.isArray(row) ? Math.max(max, row.length) : max),
      0,
    );
    if (width === 0) return undefined;
    const size = Math.min(width, TOOL_DATA_MAX_COLS);
    columns = Array.from({ length: size }, (_, index) => `列 ${index + 1}`);
    rows = rawRows.slice(0, TOOL_DATA_MAX_ROWS).map((row) =>
      Array.isArray(row)
        ? row.slice(0, size).map(toolDataText)
        : Array.from({ length: size }, () => "—"),
    );
  }
  return {
    columns,
    rows,
    total: rawRows.length,
    truncated: rawRows.length > TOOL_DATA_MAX_ROWS,
  };
}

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
  /** 内部 Turn；不写用户 Inbox、不出现在用户对话入口 */
  internal?: boolean;
  /** 静默 Turn（如开启了静默运行的定时任务）；结果只进运行记录，不在任何对话界面展示 */
  silent?: boolean;
  /** 自动通知 / 定时任务；UI 用紧凑卡片展示，不按普通对话轮次渲染 */
  kind?: "notice" | "scheduled";
  /** 定时任务名称；kind="scheduled" 时展示 */
  taskName?: string;
  /** 本轮模型步数；用于学习和效率统计，旧记录可能没有 */
  steps?: number;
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
export interface ConversationMeta {
  botId: string;
  status: ConversationStatus;
  createdAt: string;
  updatedAt: string;
  usage: Usage;
}

/** 上下文用量：字符口径，tools 为工具 schema 的近似开销 */
export interface ContextUsageView {
  used: number;
  limit: number;
  ratio: number;
  breakdown: {
    system: number;
    tools: number;
    messages: number;
  };
  /** 最后一次汇总的供应商 prompt cache 命中 token（可选，旧客户端忽略） */
  cacheReadTokens?: number;
  promptCacheMissTokens?: number;
  cacheHitRatio?: number;
}

export interface ConversationSnapshot {
  conversation: ConversationMeta;
  turns: TurnView[];
  activeTurn: TurnView | null;
  /** 同一 Bot 同时可见的多个任务块：运行中的 + 排队中的；旧客户端忽略 */
  activeTurns?: TurnView[];
  lastSeq: number;
  epoch: string;
  /** 仅表示 conversation.json 的保留窗口内还有更早；完整历史走 /history */
  hasMore: boolean;
  nextBefore?: string;
  contextUsage: ContextUsageView;
}

/**
 * 会话记录：来自 append-only 的 log.jsonl。
 * 一个 Bot 只有一条持续会话；上下文压缩不会删除这里的条目。
 */
export interface ConversationHistoryEntry {
  turnId: string;
  startedAt: number;
  user: MessageView;
  /** 未完成的 Turn 没有 turn.end，只有用户消息 */
  turn?: TurnView;
}

export interface ConversationHistoryView {
  entries: ConversationHistoryEntry[];
  hasMore: boolean;
  /** 继续向前翻页的时间戳游标 */
  nextBefore?: number;
}

/** 全局搜索命中的资源类型 */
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
export type ModelProvider =
  | "deepseek"
  | "openai"
  | "qwen"
  | "kimi"
  | "mimo"
  | "claude"
  | "google"
  | "ollama";

/** 供应商默认是否支持图片输入；自建网关可在模型条目里单独覆盖 */
export function providerSupportsImages(provider: ModelProvider, model?: string): boolean {
  if (provider === "openai" || provider === "claude" || provider === "google") return true;
  // DeepSeek V4.1 Flash 起原生支持视觉；旧文本模型（chat / reasoner）仍按纯文本处理
  if (provider === "deepseek") return /flash|vision/i.test(model ?? "");
  return false;
}

/** 设置页的供应商预设：选择后自动带出端点与可选模型 */
export const MODEL_PROVIDER_PRESETS: Array<{
  id: ModelProvider;
  label: string;
  baseUrl: string;
  models: string[];
  hint: string;
}> = [
  {
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    models: ["deepseek-flash", "deepseek-v4-pro", "deepseek-chat", "deepseek-reasoner"],
    hint: "V4.1 闪速 · 1M 上下文 · 支持思考强度",
  },
  {
    id: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    models: ["gpt-5.6", "gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.5", "gpt-4o"],
    hint: "GPT-5.6 系列 · 支持 reasoning_effort",
  },
  {
    id: "qwen",
    label: "千问（DashScope）",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    models: ["qwen4-max", "qwen3.8-max", "qwen3.8-flash", "qwen3.7-plus", "qwen3.7-flash"],
    hint: "Qwen4-Max 旗舰 · 1M 上下文",
  },
  {
    id: "kimi",
    label: "Kimi（Moonshot）",
    baseUrl: "https://api.moonshot.cn/v1",
    models: ["kimi-k3.1-pro", "kimi-k3.1-pro-highspeed", "kimi-k3"],
    hint: "K3.1 旗舰 · 1M 上下文 · 海外改用 api.moonshot.ai",
  },
  {
    id: "mimo",
    label: "小米 MiMo",
    baseUrl: "https://api.xiaomimimo.com/v1",
    models: ["mimo-v2.6-pro", "mimo-v2.6-flash", "mimo-v2.6-pro-ultraspeed"],
    hint: "V2.6 全模态 · 1M 上下文",
  },
  {
    id: "claude",
    label: "Anthropic Claude",
    baseUrl: "https://api.anthropic.com/v1",
    models: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-2"],
    hint: "5.5 系列 · OpenAI 兼容端点",
  },
  {
    id: "google",
    label: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    models: ["gemini-3.8-flash", "gemini-4-argon", "gemini-3.6-flash", "gemini-3.1-pro-preview"],
    hint: "Gemini 4 / 3.8 · OpenAI 兼容端点",
  },
  {
    id: "ollama",
    label: "Ollama（本机）",
    baseUrl: "http://127.0.0.1:11434/v1",
    models: ["qwen3", "llama3.3", "deepseek-r1", "gemma3"],
    hint: "本地模型 · 无需 API key · 先执行 ollama serve",
  },
];

/**
 * 每百万 token 单价档位。币种与填写值一致，看板只做同币种累加。
 * 输入总量 = 缓存命中 + 缓存未命中；命中价通常远低于未命中价。
 */
export interface UsagePriceTier {
  /** 输入·缓存未命中单价（必填） */
  inputPerMillion: number;
  /** 输入·缓存命中单价；省略时按未命中价计（兼容旧配置） */
  cacheReadPerMillion?: number;
  /** 输出单价（必填） */
  outputPerMillion: number;
}

/**
 * 模型单价：常态档 + 可选高峰档。
 * 未填 peak 时全天按常态档计；填了则按调用时间自动选档。
 * 兼容旧格式：仅有 inputPerMillion / outputPerMillion 时视为常态档、无命中价。
 */
export interface UsagePricing extends UsagePriceTier {
  /** 高峰时段单价；省略时全天用常态档 */
  peak?: UsagePriceTier;
}

/** 全局设置（左下角入口）：模型池 + 默认模型 + 基本信息 */
export interface ModelEntryView {
  name: string;
  provider: ModelProvider;
  model: string;
  baseUrl: string;
  hasApiKey: boolean;
  /** 备用 key 的 vault 引用；主 key 401 时自动切换（空字符串表示未配置） */
  fallbackApiKeyRef?: string;
  /** 生效中的图片输入能力（条目显式设置优先，否则取供应商默认） */
  supportsImages: boolean;
  /** 每百万 token 单价（含缓存命中价与可选高峰档）；用于用量页估算费用 */
  pricing?: UsagePricing;
}

/** 用量账本里的一次模型调用汇总 */
export interface UsageDayView {
  /** 本地日期 YYYY-MM-DD */
  date: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  /** 仅统计已配置单价的模型；没有可计价记录时为 null */
  cost: number | null;
  calls: number;
}

export interface UsageBreakdownView {
  key: string;
  label: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cost: number | null;
  calls: number;
}

export interface UsageTotalsView {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  /** 已配置单价部分的费用合计；没有可计价记录时为 null */
  cost: number | null;
  calls: number;
}

export interface UsageView {
  days: number;
  since: number;
  until: number;
  totals: UsageTotalsView;
  daily: UsageDayView[];
  byModel: UsageBreakdownView[];
  byBot: UsageBreakdownView[];
  /** 有 token 消耗但没有填写单价的模型 */
  unpricedModels: string[];
}

/** 单轮指标：增量 token 与上下文构成，用于区分「新内容未命中」和「整段缓存失效」 */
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

export interface ErrorStatView {
  at: number;
  botId: string;
  turnId?: string;
  code: string;
  httpStatus?: number;
  retryable?: boolean;
  message: string;
}

export interface ErrorCodeCountView {
  code: string;
  count: number;
  retryable: number;
  lastAt: number;
  lastMessage: string;
}

export interface ErrorSummaryView {
  since: number;
  until: number;
  total: number;
  byCode: ErrorCodeCountView[];
}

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

export const DEFAULT_COMPUTER_SETTINGS: ComputerUseSettingsView = {
  mode: "disabled",
  aiCanChangeMode: false,
  defaultScale: 1,
  typingIntervalMs: 0,
  inputSpeed: 2,
  scrollUnits: 1,
  stopHotkey: "ctrl+alt+esc",
  takeoverMinutes: 30,
  takeoverMessage: "HL Agents 正在操控你的电脑",
  approveObserve: false,
  showTakeoverBanner: false,
  cdpPort: 0,
  toolMode: "all",
};

/** 电脑操作运行状态（按 Bot 查询批准与急停） */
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
  context: "auto-summary";
}

/** 思考强度设置；auto 表示不下发，使用模型默认 */
export type ReasoningEffortSetting = "auto" | "off" | "low" | "medium" | "high";

/** 每 Bot 设置（右键 Bot 卡片）：名字、工作目录、选用模型、人格 */
export interface BotSettingsView {
  botId: string;
  name: string;
  /** 生命周期状态：retired 的 Bot 不可对话、不参与调度 */
  status: BotStatus;
  /** 自定义头像；缺省时前端按 Bot id 生成 */
  avatar?: BotAvatarStyle;
  /** 侧栏展示分组；空表示未分组 */
  group?: string;
  /** 现有分组，供选择或补全 */
  groups: string[];
  workspace: string;
  /** 该 Bot 工作目录的运行环境 */
  workspaceEnv: WorkspaceEnvironment;
  /** 宿主操作系统（process.platform）：win32 / darwin / linux */
  hostPlatform: string;
  model: string;
  models: string[];
  /** computer_task 子代理单独使用的模型条目名；缺省沿用主模型 */
  computerModel?: string;
  maxSteps: number;
  maxToolCalls: number;
  /** 自动摘要阈值（字符）；每 Bot 可调 */
  contextChars: number;
  /** auto 使用模型默认；off/low/medium/high 显式控制思考强度 */
  reasoningEffort: ReasoningEffortSetting;
  context: "auto-summary";
  /** SOUL.md 人格内容 */
  soul: string;
  /** 该 Bot 可用的工具 */
  availableTools: Array<{ name: string; risk: string; description: string }>;
  /** 已启用工具名 */
  enabledTools: string[];
  /** 技能库里的全部技能，用于每 Bot 开关列表（Windows 环境） */
  availableSkills: SkillSummaryView[];
  /** 已启用技能名；空数组表示全部关闭（Windows 环境） */
  enabledSkills: string[];
  /** 该 Bot 专属 skills 扫描目录（Windows 环境） */
  skillDirs: string[];
  /** 宿主是否支持 WSL 技能扫描 */
  skillsWslSupported: boolean;
  /** WSL 环境可用技能；宿主没有 WSL 时为空数组 */
  availableSkillsWsl: SkillSummaryView[];
  /** WSL 环境已启用技能名；空数组表示全部关闭 */
  enabledSkillsWsl: string[];
  /** 该 Bot 专属 skills 扫描目录（WSL 环境） */
  skillDirsWsl: string[];
  /** 是否可用远端（remote）工作区环境 */
  remoteSupported: boolean;
  /** remote 环境可用技能；未选连接或无远端连接时为空视图 */
  availableSkillsRemote: SkillSummaryView[];
  /** remote 环境已启用技能名 */
  enabledSkillsRemote: string[];
  /** remote 环境专属 skills 扫描目录（远端绝对路径） */
  skillDirsRemote: string[];
  /** 全局已启用的 MCP server，用于每 Bot 选择 */
  availableMcpServers: BotMcpServerView[];
  /** 该 Bot 启用的 MCP server 名；空数组表示全部关闭 */
  enabledMcpServers: string[];
  /** 已启用的 MCP 工具名（含 server 前缀）；空数组表示全部关闭 */
  enabledMcpTools: string[];
  /** 全局可用的连接器 */
  availableConnectors: ConnectorView[];
  /** 该 Bot 启用的连接器 id；空数组表示全部关闭 */
  enabledConnectors: string[];
  /** 可用的编码执行手（只有已实现的 provider） */
  availableCodeAgents: CodeAgentProviderView[];
  /** 该 Bot 挂载的编码执行手；缺省表示自己干 */
  codeAgent: CodeAgentSettings | null;
  /** 每个执行手各自的能力配置，切换 provider 不会互相覆盖（Windows 环境） */
  codeAgentCapabilities: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>>;
  /** WSL 环境下每个执行手的能力配置 */
  codeAgentCapabilitiesWsl: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>>;
  /** remote 环境下每个执行手的能力配置 */
  codeAgentCapabilitiesRemote: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>>;
  /** remote 环境使用的远端连接 id；workspaceEnv=remote 时必填 */
  workspaceConnectionId?: string;
  /** workspace 是否已由 git 管理（挂载时会自动 init，仅用于展示） */
  codeAgentWorkspaceReady: boolean;
  /** 调用 computer_* 时是否自动弹出远程桌面画面（只读观看，不接管） */
  autoOpenRemoteDesktop: boolean;
}

export type CodeAgentProvider = "pi" | "codebuddy" | "claude" | "codex";

export type CodeAgentPermission = "read-only" | "workspace-write";

export type CodeAgentStatus = "not-installed" | "needs-auth" | "ready" | "error";

export interface CodeAgentSettings {
  provider: CodeAgentProvider;
  /** 自由文本；写入时通过 session/set_config_option 应用。留空用全局默认 */
  model?: string;
  permission: CodeAgentPermission;
  /** 全权委托：不再注入 Skills/MCP/连接器，提示词要求尽量把事情派给执行手；内置读写工具仍保留 */
  codeOnly?: boolean;
}

/** 执行手能力白名单：undefined 表示沿用执行手自身默认，空数组表示全部关闭 */
export interface CodeAgentCapabilitySettings {
  tools?: string[];
  mcpServers?: string[];
  skills?: string[];
}

/**
 * 执行手的全局默认配置（按 provider 一份）。
 * 敏感值一律不落这里：apiKeyRef 是 Vault 条目引用，明文只在拉起进程时解析。
 */
export interface CodeAgentProviderConfig {
  provider: CodeAgentProvider;
  /** Vault 引用，形如 vault://<id>/<field>；留空表示沿用 CLI 自己的登录态 */
  apiKeyRef?: string;
  /** pi: 模型 provider id（deepseek / openai / google ...）；codebuddy 不用 */
  modelProvider?: string;
  /** 自定义端点；pi 写进 models.json，codebuddy 走环境变量 */
  baseUrl?: string;
  /** 全局默认模型；Bot 端 codeAgent.model 可覆盖 */
  defaultModel?: string;
  /** 单个编码任务的总时长上限（秒）；留空用默认 600 */
  taskTimeoutSeconds?: number;
  /** 连续无进展多久判定卡死（秒）；留空用默认 180 */
  idleTimeoutSeconds?: number;
  /** codebuddy 自动切换的备用模型 */
  fallbackModel?: string;
  /** pi: off/minimal/low/medium/high/xhigh/max */
  thinking?: string;
  /** codebuddy: iOA / external / internal / selfhosted，或 api-key */
  authMethod?: string;
  /** codebuddy: 中国版 internal、iOA 版 ioa、海外留空 */
  internetEnvironment?: string;
  /** codebuddy: 命令是否跑在隔离层 */
  sandbox?: boolean;
  /** 全局默认工具白名单；undefined 用执行手默认，空数组表示全部关闭 */
  tools?: string[];
  /** 全局默认 MCP server 名单；undefined 用执行手默认，空数组表示全部关闭 */
  mcpServers?: string[];
  /** 全局默认技能名单；undefined 用执行手默认，空数组表示全部关闭 */
  skills?: string[];
  /** 额外环境变量（非敏感），如 PI_ACP_ENABLE_EMBEDDED_CONTEXT */
  extraEnv?: Record<string, string>;
  updatedAt?: number;
}

/** 给前端的配置视图：只有「是否配置」，绝不回显密钥明文 */
export interface CodeAgentConfigView extends CodeAgentProviderConfig {
  hasApiKey: boolean;
  /** 从 Vault 条目元数据取的可提示信息，如条目标题 */
  apiKeyLabel?: string;
  /** 配置是否已在运行实例中生效 */
  effective: boolean;
}

export interface CodeAgentProviderView {
  provider: CodeAgentProvider;
  label: string;
  status: CodeAgentStatus;
  version?: string;
  binaryPath?: string;
  supportsReadOnly: boolean;
  /** 是否把 fs/terminal 操作代理给客户端；决定路径守卫是否真正生效 */
  routesFs: boolean;
  /** 宿主可下发的工具白名单清单；空数组表示该执行手不支持 */
  tools: string[];
  /** 宿主能否强制限定 MCP / Skills；不能时 UI 直接说明原因 */
  supportsMcp: boolean;
  supportsSkills: boolean;
  mcpUnsupportedReason?: string;
  skillsUnsupportedReason?: string;
  hint?: string;
}

export type ConnectorKind = "windows-notify" | "stdio";
export type ConnectorState = "connected" | "disconnected" | "error" | "disabled";
export type ConnectorSourceKind = "github" | "git" | "archive" | "file" | "local";

export interface ConnectorSourceView {
  kind: ConnectorSourceKind;
  url: string;
  ref?: string;
  subdir?: string;
}

export interface ConnectorToolView {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  risk: "read" | "write" | "destructive";
  idempotent: boolean;
  /** 包作者声明的触发提示，注入 system prompt；没有就不注入 */
  hint?: string;
}

export interface ConnectorRuntimeView {
  type: "notify" | "stdio";
  command: string;
  args: string[];
  timeoutMs?: number;
}

export interface ConnectorVersionView {
  contentHash?: string;
  commit?: string;
}

export interface ConnectorUpdateView {
  id: string;
  current: ConnectorVersionView;
  latest: ConnectorVersionView;
  changed: boolean;
  error?: string;
}

/** 连接器管理页展示的包信息；token 只在全局管理页返回 */
export interface ConnectorView {
  id: string;
  kind: ConnectorKind;
  name: string;
  title: string;
  description: string;
  version: string;
  origin: "managed" | "local";
  enabled: boolean;
  trusted: boolean;
  state: ConnectorState;
  tools: ConnectorToolView[];
  runtime?: ConnectorRuntimeView;
  bridge?: { script?: string; platform?: string };
  source: ConnectorSourceView;
  lastSeenAt?: string;
  machine?: string;
  lastError?: string;
  token?: string;
  /** 该连接器被多少个 Bot 启用 */
  botCount: number;
}

/** 每 Bot 可选择的 MCP server（只含全局启用的） */
export interface BotMcpServerView {
  name: string;
  transport: "stdio" | "http";
  state: "connected" | "connecting" | "error";
  toolCount: number;
}

/** 微信 iLink（个人微信私聊）通道状态 */
export type WechatStateStatus =
  | "disabled"
  | "unbound"
  | "connecting"
  | "connected"
  | "expired"
  | "error";

export interface WechatStatusView {
  enabled: boolean;
  botId: string;
  attachments: boolean;
  /** 是否把一个 Turn 的回复按段落拆成多条消息 */
  splitReplies: boolean;
  status: WechatStateStatus;
  botName?: string;
  accountId?: string;
  userId?: string;
  lastError?: string;
}

export interface WechatQrStart {
  qrcode: string;
  qrcodeImgContent: string;
}

export interface WebMeta {
  apiVersion: number;
  uiFontSize?: UiFontSize;
  uiTheme?: UiTheme;
  model: string;
  /** 自动摘要阈值（字符数），输入框的模型面板里展示 */
  maxContextChars?: number;
  host: {
    id: string;
    name: string;
    version: string;
    os: string;
    publicUrl?: string;
  };
  tools: Array<{ name: string; risk: string; description?: string }>;
}

export type ServerEvent =
  | {
      type: "conversation";
      conversation: ConversationMeta;
      activeTurn: TurnView | null;
      activeTurns?: TurnView[];
      lastSeq: number;
      epoch: string;
    }
  | {
      type: "turn.start";
      turnId: string;
      clientTurnId: string;
      userContent: string;
      userAttachments?: AttachmentView[];
      /** 已接收但尚未开始执行；界面显示独立的排队任务块 */
      queued?: boolean;
      /** 静默 Turn；客户端跳过，不创建对话任务块 */
      silent?: boolean;
      /** @ 委托产生的影子 Turn；值为目标 Bot id，客户端不应把它当成来源会话的 activeTurn */
      forwardedTo?: string;
      ts: number;
      seq: number;
    }
  | { type: "run"; turnId: string; event: RunEvent; seq: number }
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
  | { type: "wechat.changed"; action: "status" | "configured" | "login" | "logout" }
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
    }
  | { type: "approval.resolved"; id: string; approved: boolean };

/** 远程访问信息（配对二维码/链接） */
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

export interface InboxView {
  entries: InboxEntryView[];
  unread: Record<string, number>;
  unreadTotal: number;
}

export interface InboxEntryView {
  id: string;
  botId: string;
  botName?: string;
  type: "reply" | "question" | "failure" | "notice";
  title: string;
  /** 通知正文；收件箱卡片与桌面通知都会展示 */
  detail?: string;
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
  source: "session" | "learning" | "knowledge" | "skill" | "bot";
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
export interface MemoryScope {
  readKeys: string[];
  writeKeys: string[];
  privateNotes: boolean;
}

/** 共享事实建议；经审核后才落库 */
export interface FactProposal {
  key: string;
  value: string;
  evidence: string;
  confidence: "high" | "medium" | "low";
}

/** 保管库条目类型：登录、联系人、通用文本、单密钥 */
export type VaultKind = "login" | "contact" | "note" | "secret";

/** 条目字段：secret=true 时只有显式「显示」接口才返回明文 */
export interface VaultFieldView {
  key: string;
  label: string;
  secret: boolean;
  /** 字段级引用 vault://<id>/<key>；提案里的字段没有 ref */
  ref?: string;
  value?: string;
}

/** 保管库条目：默认只暴露元数据与非敏感字段，密文永不随列表返回 */
export interface VaultItemView {
  id: string;
  ref: string;
  kind: VaultKind;
  title: string;
  /** 兼容旧字段：等同 title */
  label: string;
  fields: VaultFieldView[];
  tags?: string[];
  ownerBotId?: string;
  /** 可用目标域 allowlist（精确主机或 *.后缀）；http/browser 之外的工具在设定后不可用 */
  allowedHosts?: string[];
  createdBy: "user" | "bot";
  createdAt: string;
  updatedAt: string;
}

/** Bot 提出的待确认保管库条目；用户接受后才进入保管库 */
export interface VaultProposalView {
  id: string;
  botId: string;
  conversationId?: string;
  turnId?: string;
  kind: VaultKind;
  title: string;
  fields: VaultFieldView[];
  tags?: string[];
  allowedHosts?: string[];
  status: "pending" | "accepted" | "rejected";
  createdItemId?: string;
  createdAt: string;
  updatedAt: string;
}

export type FactProposalStatus = "pending" | "accepted" | "rejected";

/** 待审核队列中的事实建议；接受后才会写入目标 Bot 的事实库 */
export interface FactProposalView {
  id: string;
  taskId: string;
  proposerId: string;
  targetBotId: string;
  key: string;
  value: string;
  evidence: string;
  confidence: "high" | "medium" | "low";
  status: FactProposalStatus;
  createdAt: string;
  updatedAt: string;
  reviewedAt?: string;
  reviewNote?: string;
  factId?: string;
}

/** 定时任务的重复方式；weekday 采用 0=周日 … 6=周六 */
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
export interface BotOptionView {
  id: string;
  name: string;
  group?: string;
  status: "active" | "paused" | "retired";
  model: string;
}

export interface ScheduledTasksView {
  tasks: ScheduledTaskView[];
  runs: ScheduledTaskRunView[];
  bots: BotOptionView[];
}

/** 长期记忆：按键事实（当前状态，可撤销） */
export interface FactView {
  id: string;
  key: string;
  body: string;
  status: "active" | "superseded";
  supersedesId?: string;
  volatility: "persistent" | "evolving";
  source: "user_explicit" | "repeated" | "inferred";
  evidenceIds: string[];
  observedAt: string;
  validFrom?: string;
  validTo?: string;
  createdAt: string;
  updatedAt: string;
}

/** 长期记忆：带时间戳的情景事件 */
export interface EpisodeView {
  id: string;
  topic: string;
  body: string;
  occurredAt: string;
  evidenceIds: string[];
  relatedKeys?: string[];
  createdAt: string;
}

export interface MemoryFactsView {
  facts: FactView[];
  pendingCount: number;
}

export interface MemoryEpisodesView {
  episodes: EpisodeView[];
}

/** 专属知识库（独立于 memory）：可复用的经验、做法、坑与判断规则 */
export type KnowledgeType = "pitfall" | "runbook" | "concept" | "tool" | "project";
export type KnowledgeStatus = "active" | "draft" | "archived";
export type KnowledgeConfidence = "high" | "medium" | "low";

export interface KnowledgeDocView {
  id: string;
  title: string;
  type: KnowledgeType;
  tags: string[];
  status: KnowledgeStatus;
  confidence: KnowledgeConfidence;
  createdAt: string;
  updatedAt: string;
  createdBy: "bot" | "user";
  updatedBy: "bot" | "user";
  userEdited: boolean;
  lockedByUser: boolean;
  sourceTurns: string[];
  sourceTools: string[];
  supersedes: string[];
  body: string;
}

export interface KnowledgeSummaryView {
  total: number;
  active: number;
  draft: number;
  archived: number;
  byType: Record<KnowledgeType, number>;
  updatedAt?: string;
}

export interface KnowledgeFolderView {
  /** 完整目录 id，例如 pitfalls/deepseek/sse */
  id: string;
  type: KnowledgeType | "_archive";
  /** 相对一级类型目录的显示路径 */
  path: string;
  docCount: number;
}

/** 整理建议：只给出待确认的动作，不自动改写正文 */
export type KnowledgeSuggestionKind = "duplicate" | "stale" | "fragment";
export interface KnowledgeSuggestionView {
  id: string;
  kind: KnowledgeSuggestionKind;
  title: string;
  reason: string;
  docIds: string[];
}

export interface KnowledgeView {
  summary: KnowledgeSummaryView;
  docs: KnowledgeDocView[];
  folders: KnowledgeFolderView[];
  index: string;
}

export interface KnowledgeSearchResultView {
  id: string;
  title: string;
  type: KnowledgeType;
  tags: string[];
  status: KnowledgeStatus;
  score: number;
  snippet: string;
}

export interface KnowledgeCommitView {
  hash: string;
  subject: string;
  date: string;
}

/** 技能来源：受管安装 / 本地只读 / 内置 */
export type SkillOrigin = "managed" | "local" | "builtin";
export type SkillSourceKind = "github" | "git" | "archive" | "file" | "local" | "authored";

export interface SkillSourceView {
  kind: SkillSourceKind;
  url: string;
  ref?: string;
  subdir?: string;
}

export interface SkillVersionView {
  /** Git 来源的 commit；压缩包来源为空 */
  commit?: string;
  /** SKILL.md 内容摘要，用于检测本地改动 */
  contentHash?: string;
}

/** 技能列表项：不含正文，供列表与开关使用 */
export interface SkillSummaryView {
  name: string;
  description: string;
  triggers: string[];
  userInvocable: boolean;
  /** 菜单里的一行触发说明（≤20 字） */
  whenToUse: string;
  origin: SkillOrigin;
  source?: SkillSourceView;
  version?: SkillVersionView;
  installedAt?: string;
  updatedAt?: string;
  /** 用户改过正文，更新时需确认 */
  userEdited: boolean;
  /** 可手动编辑（仅受管安装） */
  editable: boolean;
  /** 可卸载（仅受管安装） */
  removable: boolean;
  /** 启用该技能的 Bot 数 */
  enabledBots: number;
  /** 自建技能的作者 Bot id；只有作者默认可见 */
  authoredBy?: string;
  /** 已探测到远端有更新 */
  updateAvailable?: boolean;
}

export interface SkillView extends SkillSummaryView {
  /** SKILL.md 原文（含 frontmatter） */
  content: string;
  /** 去掉 frontmatter 的正文 */
  body: string;
  /** 技能目录绝对路径 */
  dir: string;
}

export interface SkillLibraryView {
  skills: SkillSummaryView[];
  localDirs: string[];
  warnings: string[];
  scannedAt: string;
}

/** 按运行环境分组的技能库：windows 用宿主目录，wsl 用发行版内目录，remote 用远端目录 */
export interface SkillLibrariesView {
  windows: SkillLibraryView;
  wsl: SkillLibraryView;
  /** remote 环境技能库；未选远端连接时为空视图 */
  remote: SkillLibraryView;
  /** 宿主操作系统（process.platform）：win32 / darwin / linux */
  hostPlatform: string;
  /** 宿主是否可用 WSL；不可用时 wsl 为空视图 */
  wslSupported: boolean;
  /** 实际使用的发行版名 */
  wslDistro?: string;
  /** 是否可用远端环境 */
  remoteSupported: boolean;
}

/** 按运行环境分组的执行手探测结果 */
export interface CodeAgentProvidersView {
  windows: CodeAgentProviderView[];
  wsl: CodeAgentProviderView[];
  /** remote 环境执行手探测结果；未选远端连接时为空数组 */
  remote: CodeAgentProviderView[];
  /** 宿主操作系统（process.platform）：win32 / darwin / linux */
  hostPlatform: string;
  /** 宿主是否可用 WSL；不可用时 wsl 为空数组 */
  wslSupported: boolean;
  /** 实际使用的发行版名 */
  wslDistro?: string;
  /** 是否可用远端环境 */
  remoteSupported: boolean;
}

export interface SkillUpdateView {
  name: string;
  current?: SkillVersionView;
  latest?: SkillVersionView;
  changed: boolean;
  error?: string;
}

export interface SkillInstallPreviewView {
  skills: SkillSummaryView[];
  warnings: string[];
}

export interface SkillInstallResultView {
  installed: SkillSummaryView[];
  skipped: Array<{ name: string; reason: string }>;
  warnings: string[];
}

/** MCP server 配置来源：config.yaml 只读基线 / 页面管理 */
export type McpServerSource = "config" | "dir" | "web";
export type McpTransportKind = "stdio" | "http";
export type McpServerState = "connected" | "connecting" | "error" | "disabled";

export interface McpToolView {
  /** 内部名：mcp.<server>.<tool> */
  name: string;
  /** server 侧原始工具名 */
  rawName: string;
  description?: string;
  risk: "write" | "destructive";
}

/** MCP server 列表项；env/headers 只回 key，不回传明文 */
export interface McpServerView {
  name: string;
  transport: McpTransportKind;
  source: McpServerSource;
  enabled: boolean;
  /** Web 配置覆盖了 config.yaml 的同名条目 */
  overridden: boolean;
  state: McpServerState;
  tools: McpToolView[];
  toolCount: number;
  lastError?: string;
  lastConnectedAt?: string;
  lastRefreshAt?: string;
  /** 有多少 Bot 会看到该 server 的工具（enabledTools 为 undefined 或包含工具名） */
  enabledBots: number;
  envKeys: string[];
  headerKeys: string[];
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  timeoutMs?: number;
  allowTools?: string[];
  denyTools?: string[];
  allowDestructive?: boolean;
  allowPrivate?: boolean;
}

export interface McpTestResultView {
  ok: boolean;
  tools: McpToolView[];
  error?: string;
}

/** 预设目录字段：模板字符串里的 {{key}} 由用户填写 */
export interface McpCatalogField {
  key: string;
  label: string;
  placeholder?: string;
  required?: boolean;
}

/** 一条 MCP 预设；config 里的 {{key}} 会被字段值替换 */
export interface McpCatalogEntry {
  id: string;
  /** 默认 server 名，需符合 name 规则 */
  name: string;
  title: string;
  description: string;
  transport: McpTransportKind;
  config: Record<string, unknown>;
  fields: McpCatalogField[];
  docs?: string;
}

/** 从其它客户端配置里发现的一个 server */
export interface McpImportServerView {
  name: string;
  transport: McpTransportKind;
  command?: string;
  url?: string;
  envKeys: string[];
  headerKeys: string[];
  /** 当前已存在同名 server（导入后成为页面配置覆盖） */
  exists: boolean;
}

export interface McpImportSourceView {
  path: string;
  label: string;
  servers: McpImportServerView[];
  error?: string;
}

export interface McpImportResultView {
  servers: McpServerView[];
  imported: string[];
  skipped: Array<{ name: string; reason: string }>;
}

/** 自学习状态：单个 Bot 维度，供 Bot 设置页排查和回滚 */
export interface LearningConfigView {
  /** 是否允许沉淀 pitfall / runbook，并在后续回合召回 */
  knowledge: boolean;
  /** 是否允许生成、注入、物化试用规则 */
  rules: boolean;
  /** 是否允许把成功的 runbook 升级为自建技能，并继续改写该技能 */
  autoSkills: boolean;
  /** 每个 Bot 每天允许外环复盘的次数；-1 表示不限 */
  callBudget: number;
  /** 每个 Bot 每天允许外环复盘消耗的最大 token 数；-1 表示不限 */
  tokenBudget: number;
  /** 外环复盘使用的模型名；空字符串表示跟随 Bot 当前模型 */
  model: string;
}

export interface LearningBudgetView {
  date: string;
  count: number;
  tokens: number;
  /** -1 表示不限次数 */
  callLimit: number;
  /** -1 表示不限 token */
  tokenLimit: number;
}

export interface LearningRuleView {
  id: string;
  trigger: string;
  action: string;
  evidence: number;
  successes: number;
  failures: number;
  status: string;
  lastAt: string;
}

export interface LearningSkillOutcomeView {
  skill: string;
  successes: number;
  failures: number;
  status: string;
  lastAt: string;
}

export interface LearningPreferenceView {
  id: string;
  kind: "prefer" | "avoid";
  text: string;
  evidence: number;
  successes: number;
  failures: number;
  status: string;
  lastAt: string;
}

export interface LearningPromotionView {
  docId: string;
  skill: string;
  revisions: number;
  at: string;
  /** 该自建技能可用的快照数 */
  snapshots: number;
}

export interface LearningSoulRuleView {
  trigger: string;
  action: string;
  evidence: number;
}

export interface LearningSoulView {
  /** SOUL 受管区块内已物化的规则数 */
  managed: number;
  /** 受管区块标记是否损坏 */
  malformed: boolean;
  /** 可回滚快照数 */
  snapshots: number;
  /** 受管区块内的规则正文 */
  rules: LearningSoulRuleView[];
}

export interface LearningEffectView {
  /** 自动文档总数 */
  docs: number;
  active: number;
  draft: number;
  recalls: number;
  successes: number;
  failures: number;
}

export interface LearningTraceView {
  turnId: string;
  at: number;
  status: string;
  source: string;
  steps: number;
  toolCalls: number;
  toolErrors: number;
  steerCount: number;
  signals: string[];
  recallHits: number;
  ruleHits: number;
}

export interface LearningTraceDetailView extends LearningTraceView {
  user: string;
  assistant: string;
  durationMs: number;
  tools: Array<{ name: string; state: string; summary?: string; errorCode?: string }>;
}

export interface LearningAuditView {
  at: string;
  turnId: string;
  action: string;
  kind?: string;
  target?: string;
  title?: string;
  confidence?: string;
  reason?: string;
  evidence?: string[];
}

export interface LearningDeadLetterView {
  id: string;
  type: string;
  createdAt: string;
  status: string;
  attempts: number;
  lastError?: string;
  nextAttemptAt?: string;
  /** 只含 Turn / 消息 id 的摘要；不含队列原始 payload 里的用户原话 */
  detail?: string;
}

/** AI 在环诊断的深度：规则快筛 → 轻度 LLM 诊断 → 深度复盘 */
export type DiagnosisDepth = "screen" | "light" | "deep";
/** 单指标判定，沿用最小事实口径：bad > failed > good */
export type DiagnosisVerdict = "good" | "bad" | "failed";

/** 单条诊断指标；verdict 与 reason/evidence 是唯一事实，不存分数与阈值 */
export interface DiagnosisMetricView {
  name: string;
  verdict: DiagnosisVerdict;
  reason: string;
  evidence: Record<string, unknown>;
}

/** 一次深度切换：从哪层切到哪层、为什么 */
export interface DiagnosisRouteView {
  from: DiagnosisDepth | "start";
  to: DiagnosisDepth;
  reason: string;
  at: number;
}

/** 隐式验证状态：由后续用户 replayed/纠正反馈驱动 */
export type DiagnosisVerification = "pending" | "confirmed" | "rejected";

/** 一次 AI 在环诊断的完整记录，以 turnId 为唯一键 */
export interface DiagnosisView {
  turnId: string;
  botId: string;
  at: number;
  /** 最终停留的深度 */
  depth: DiagnosisDepth;
  /** 记录 verdict，从 metrics 派生 */
  verdict: DiagnosisVerdict;
  reason: string;
  metrics: DiagnosisMetricView[];
  /** 深度双向切换历史 */
  routes: DiagnosisRouteView[];
  /** 深度复盘的模型自评（仅 deep 层有） */
  selfAssessment?: string;
  verification: DiagnosisVerification;
  verificationAt?: number;
  verificationNote?: string;
  /** 本次诊断写入的知识/规则/偏好/技能，验证失败时用于自动回滚 */
  writes: Array<{ kind: "knowledge" | "rule" | "preference" | "skill"; id: string }>;
  usage: { inputTokens: number; outputTokens: number };
}

export interface LearningView {
  config: LearningConfigView;
  budget: LearningBudgetView;
  effect: LearningEffectView;
  rules: LearningRuleView[];
  preferences: LearningPreferenceView[];
  skillOutcomes: LearningSkillOutcomeView[];
  promotions: LearningPromotionView[];
  soul: LearningSoulView;
  traces: LearningTraceView[];
  audit: LearningAuditView[];
  deadLetters: LearningDeadLetterView[];
  /** 最近的 AI 诊断记录，供设置页排查判定与验证状态 */
  diagnosis: DiagnosisView[];
}

export * from "./browser.ts";
export * from "./identity.ts";
export * from "./envelope.ts";
export * from "./capabilities.ts";
export * from "./deployment.ts";
export * from "./domain.ts";
