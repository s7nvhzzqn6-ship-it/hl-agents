
/** 从 index.ts 拆出的runtime 契约（纯类型/运行时值按域分组）。 */

import { showToolDataList, type PlanStepView, type PlanView, type ToolDataView, type ToolStepView } from "./_conversation.ts";
import type { ModelProvider, VideoTransport } from "./_provider.ts";
import type { ComputerUseSettingsView } from "./_computer.ts";

const TOOL_STEPS_MAX = 80;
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

export function normalizeToolSteps(value: unknown): ToolStepView[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const steps: ToolStepView[] = [];
  for (const item of value.slice(0, TOOL_STEPS_MAX)) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!name) continue;
    const summary = typeof raw.summary === "string" ? raw.summary.trim().slice(0, 2_000) : "";
    const preview = typeof raw.preview === "string" ? raw.preview.trim().slice(0, 2_400) : "";
    const errorCode = typeof raw.errorCode === "string" ? raw.errorCode.trim().slice(0, 80) : "";
    steps.push({
      name,
      state: raw.state === "done" ? "done" : raw.state === "running" ? "running" : "error",
      ...(summary ? { summary } : {}),
      ...(preview ? { preview } : {}),
      ...(errorCode ? { errorCode } : {}),
    });
  }
  return steps.length > 0 ? steps : undefined;
}

/** 本轮产出的、可直接下载的工作区文件 */
export const PLAN_TOOL_NAME = "update_plan";

/** 电脑操作委派工具名：主模型只看到这一个工具，内部 computer_* 由专用子代理执行 */
export const COMPUTER_TASK_TOOL_NAME = "computer_task";

/** 通用执行子代理委派工具名：思考模型用它把具体工作交给执行模型 */
export const DELEGATE_TASK_TOOL_NAME = "delegate_task";

/** 支持委派的执行子代理结果状态（running 仅用于后台任务立即返回的占位状态） */
export const DELEGATE_TASK_STATUSES = ["running", "done", "blocked", "budget", "error"] as const;
export type DelegateTaskStatus = (typeof DELEGATE_TASK_STATUSES)[number];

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
      return parsed.command.trim().slice(0, 2_000);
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
  NO_PROGRESS: "连续只读查资料空转，已中止",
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
  SKILL_PREFLIGHT_REQUIRED: "需要先加载对应技能",
  SKILL_WRAPPER_PREFERRED: "请优先使用技能封装命令",
  SKILL_SCRIPT_PREFERRED: "请优先使用现成封装/脚本",
  DELEGATE_REQUIRED: "请改用子代理执行",
  DELEGATE_BUSY: "已有执行子任务运行中",
  DELEGATE_CONTINUATION_LIMIT: "子代理续聊次数已用完",
  WRITE_SCOPE_VIOLATION: "写入超出声明范围",
  BACKGROUND_UNSUPPORTED: "当前环境不支持后台任务",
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
  // 远端节点 / 执行器（阶段 2b）
  NODE_OFFLINE: "远端节点离线，消息未送达",
  NODE_PROCESS_DOWN: "远端 Bot 进程未运行",
  NODE_UNREACHABLE: "无法连接远端节点",
  NODE_HTTP_401: "远端节点凭证无效",
  NODE_HTTP_404: "远端节点未部署该 Bot",
  NODE_HTTP_500: "远端节点执行失败",
  REMOTE_INVOKE_TIMEOUT: "远端调用超时",
  REMOTE_INVOKE_FAILED: "远端调用失败",
  REMOTE_EXEC_FAILED: "远端命令执行失败",
  REMOTE_CONNECT_FAILED: "远端连接失败",
  REMOTE_UNAVAILABLE: "远端执行不可用",
  PATH_OUTSIDE_WORKSPACE: "路径超出工作区",
  interrupted: "已中断",
  aborted: "已中止",
  failed: "执行失败",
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
 * 历史兼容：把工具输出的 JSON 数组解析成表格数据（界面已不再自动渲染成数据列表）。
 * 支持顶层数组，也支持 `{ data: [...] }` / `{ bugs: [...] }` 这类常见包装。
 */
export function parseToolData(content: string, toolName?: string): ToolDataView | undefined {
  if (toolName && !showToolDataList(toolName)) return undefined;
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

export function providerSupportsImages(provider: ModelProvider, model?: string): boolean {
  if (provider === "openai" || provider === "claude" || provider === "google") return true;
  // DeepSeek V4.1 Flash 起原生支持视觉；旧文本模型（chat / reasoner）仍按纯文本处理
  if (provider === "deepseek") return /flash|vision/i.test(model ?? "");
  // OpenCode Go 混合多家的模型：按已知多模态模型族判断，其余默认关闭（可在模型设置里手动开启）
  if (provider === "opencode-go") {
    return /deepseek.*flash|glm-5\.[34]|kimi|mimo|minimax|qwen3\.[78]|gpt-|grok|claude|gemini|step-5|hy4|longcat|muse|subq/i.test(
      model ?? "",
    );
  }
  return false;
}

/** 供应商默认是否支持原生视频输入；未知模型可在模型设置里手动开启。 */
export function providerSupportsVideo(provider: ModelProvider, model?: string): boolean {
  // Gemini 原生视频走 Files API + 原生 generateContent 适配器
  if (provider === "google") return /gemini/i.test(model ?? "");
  // Qwen VL/Omni 等 OpenAI 兼容视频模型通过 video_url content part 发送
  if (provider === "qwen") return /vl|omni|video/i.test(model ?? "");
  return false;
}

/** 视频输入默认传输方式：OpenAI 兼容网关用 video_url，Google 用 Files API。 */
export function providerDefaultVideoTransport(provider: ModelProvider): VideoTransport {
  return provider === "google" ? "gemini-files" : "openai-video-url";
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
    id: "opencode-go",
    label: "OpenCode Go",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    models: [
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-fast",
      "deepseek-v4-pro",
      "glm-5.4",
      "glm-5.3-flash",
      "kimi-k3.1-pro",
      "mimo-v2.6-pro",
      "minimax-m4",
      "qwen3.8-flash",
      "gpt-6-luna",
      "grok-4.7",
      "claude-haiku-5-5",
    ],
    hint: "Go 订阅 · OpenAI 兼容端点 · 自动附带 x-opencode-session 与客户端 User-Agent",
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