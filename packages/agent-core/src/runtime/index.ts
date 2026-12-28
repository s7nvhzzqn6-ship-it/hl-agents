import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { mergeUsage, normalizeUsage, ProviderError } from "@hl/ai";
import type {
  ContentBlockDetail,
  ImageInput,
  Message,
  Provider,
  ReasoningEffort,
  StopReason,
  ToolCall,
  Usage,
  UsageCall,
} from "@hl/ai";
import type { ToolContext, ToolResult } from "../types.ts";
import { ToolRegistry } from "../tools/index.ts";
import { TOOL_OUTPUT_MAX_BYTES, TOOL_OUTPUT_MAX_LINES, truncateToolOutput } from "../tool-output.ts";

export type RunEvent =
  | { type: "step"; index: number }
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "tool_result"; call: ToolCall; result: ToolResult }
  | {
      type: "done";
      stopReason: StopReason;
      usage?: Usage;
      /** 本轮每次模型调用（含备用模型/子代理）的实际模型名、时间与用量 */
      usageCalls?: UsageCall[];
    }
  | {
      type: "error";
      message: string;
      code?: string;
      retryable?: boolean;
      /** 本轮在失败前已经产生的用量；供账本仍按实际调用计费 */
      usage?: Usage;
      usageCalls?: UsageCall[];
      /** 内容审核命中的关键词；调用方据此从历史中清洗 */
      blockedKeyword?: string;
      /** 拦截详情（规则名/上游原因）；只给宿主写本地排查日志 */
      blockedDetail?: ContentBlockDetail;
      /** 上游 HTTP 状态；用于把 401/400/429 归类成稳定错误码 */
      httpStatus?: number;
    };

export interface RuntimeOptions {
  provider: Provider;
  model: string;
  /** 模型条目名（账单/单价按该名字查）；缺省用 model */
  modelName?: string;
  /** 主模型请求失败且尚未输出内容时切换到的备用模型 */
  fallbackProvider?: Provider;
  fallbackModel?: string;
  /** 备用模型的条目名；缺省用 fallbackModel */
  fallbackModelName?: string;
  /** 每次模型调用产生用量时回调（含实际模型条目名与调用时间） */
  onUsage?: (call: UsageCall) => void;
  /** 同一模型的备用鉴权 Provider；主 key 返回 401 时切换，模型不变 */
  authFallbackProvider?: Provider;
  tools: ToolRegistry;
  systemPrompt: string;
  workspace: string;
  maxSteps?: number;
  maxToolCalls?: number;
  maxContextChars?: number;
  /** 发给模型的历史消息里最多保留最近多少张图片；更早的图片消息只留文字，避免每步重发全部截图（默认 2） */
  maxRequestImages?: number;
  /** 超限时静默裁剪历史；宿主自己管理摘要压缩时应设为 false（默认 true） */
  trimHistory?: boolean;
  /** 长任务中保留最近多少条工具回显原文，更早的大段输出自动折叠为摘要（默认 16；0 关闭） */
  keepRecentToolResults?: number;
  /** 折叠后的旧工具回显目标长度上限（字符，默认 1,200） */
  staleToolResultChars?: number;
  /** 旧工具回显折叠后的总字符预算（默认随 maxContextChars 缩放，约 8%，10k–80k） */
  staleToolResultTotalChars?: number;
  /** 折叠后的旧 toolCalls.arguments 目标长度上限（字符，默认 1,200；0 关闭） */
  staleToolArgChars?: number;
  /** 旧 toolCalls.arguments 折叠后的总字符预算（默认随 maxContextChars 缩放，约 5%，8k–50k） */
  staleToolArgTotalChars?: number;
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
  /** 自适应思考强度：规划/纠错/停滞步用 high，常规工具执行步用 low，不影响提示词缓存前缀 */
  adaptiveReasoning?: boolean;
  logger?: (event: Record<string, unknown>) => void;
  /** 危险工具执行前由宿主审批；返回 false 时拒绝本次调用。 */
  approveTool?: (request: {
    tool: import("../types.ts").Tool;
    input: unknown;
    ctx: ToolContext;
  }) => Promise<boolean>;
  /**
   * 流式动作：模型每输出一整行文本就回调。返回工具名与参数时立即执行，
   * 让首个动作不必等模型生成完；未启用时行为完全不变。
   */
  streamActionLine?: (line: string) => { name: string; input?: unknown } | null;
  /** 本地快捷命令：用户输入整句命中时直接执行工具，不请求模型 */
  localCommand?: (text: string) => { name: string; input?: unknown } | null;
  /** 用户接管检测：返回 true 时丢弃在途动作并结束本轮 */
  userInterrupt?: () => boolean | Promise<boolean>;
  /** 边说边执行：流式动作在后台串行执行，模型文本继续实时输出；默认关闭保持原行为 */
  concurrentStreamActions?: boolean;
  /** 行式完成标记：命中后不再带着观察结果继续下一轮 planner 循环 */
  streamDoneLine?: (line: string) => boolean;
  /** 启用 planner 循环：行命令执行后带着观察结果继续请求模型，默认关闭 */
  streamPlannerLoop?: boolean;
  /** 每轮开始前回调（同步）：用于按用户输入自动预加载延迟工具组 */
  beforeRun?: (input: string) => void;
  /**
   * 上下文溢出时的持久化压缩回调：接收当前 runtime 消息，返回摘要与要保留的 tail；
   * 返回 null 表示无法压缩，runtime 会继续走丢图/收缩/最小请求兜底。
   */
  compactInTurn?: (
    messages: readonly import("@hl/ai").Message[],
  ) => Promise<{ summary: string; tail: import("@hl/ai").Message[] } | null>;
}

interface StreamActionTask {
  call: ToolCall;
  line: string;
  promise: Promise<ToolResult>;
  settled?: ToolResult;
  emittedCall?: boolean;
  emittedResult?: boolean;
}

/** 连续只读查资料达到该次数后开始注入停滞警告 */
const EXPLORATION_NUDGE_AT = 8;
/** 连续只读查资料达到该次数后暂停继续执行只读工具，强制模型行动或收尾 */
const EXPLORATION_BLOCK_AT = 24;
const EXPLORATION_TOOL_NAMES = new Set([
  "read",
  "workspace_search",
  "skill_load",
  "skill_search",
  "knowledge_search",
  "history_search",
]);
const ACTION_COMMAND_RE =
  /(?:^|[;&|\n]\s*)(?:bash\s+scripts\/|python3?\b|node\b|npm\b|pnpm\b|npr\b(?!\s+--help)|mdrun\b|curl\b|wget\b|ssh\b|scp\b|tee\b|rm\s|mv\s|cp\s|mkdir\b|touch\b|chmod\b|sed\s+-i|perl\s+-i|git\s+(?:commit|push|apply|checkout|reset|add))/;

/** 设备侧 CLI 命令里会改变状态的关键字；show/dump/cat 这类只读命令不算实际操作。 */
const DEVICE_MUTATION_RE =
  /\b(?:set|add|delete|del|clear|clear-statistics|reboot|reload|restart|reset|start|stop|write|edit|create|remove|kill|pkill|rm|mv|cp|mkdir|chmod|touch|apply|push|import)\b/i;
const REMOTE_MUTATION_RE =
  /\b(?:reboot|poweroff|shutdown|halt|rm|mv|cp|mkdir|chmod|chown|kill|pkill|tee|python3?|node|systemctl\s+(?:restart|stop|start)|service\s+\S+\s+(?:restart|stop|start)|sed\s+-i)\b|(?:^|[^>])>{1,2}(?![>&])/i;
const READ_ONLY_COMMANDS = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "grep",
  "rg",
  "find",
  "awk",
  "wc",
  "cut",
  "sort",
  "uniq",
  "file",
  "stat",
  "echo",
  "printf",
  "pwd",
  "date",
  "type",
  "which",
  "whereis",
  "tree",
  "less",
  "more",
  "jq",
  "tr",
  "diff",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "test",
  "true",
  "false",
  "sleep",
  "tcpdump",
  "ss",
  "netstat",
  "uptime",
  "ps",
  "free",
  "df",
  "du",
  "uname",
  "hostname",
  "whoami",
  "id",
  "ping",
  "dig",
  "nslookup",
]);

/** 按 shell 分隔符拆段（保留引号内内容），用于判断一条 bash 是否真的只读。 */
function splitShellSegments(script: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  const push = (): void => {
    const trimmed = current.trim();
    if (trimmed) out.push(trimmed);
    current = "";
  };
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i]!;
    if (quote) {
      current += ch;
      if (ch === quote && script[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const next = script[i + 1];
    if (ch === "\n" || ch === ";") {
      push();
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      push();
      i += 1;
      continue;
    }
    if (ch === "|") {
      push();
      continue;
    }
    current += ch;
  }
  push();
  return out;
}

function shellTokens(segment: string): string[] {
  return (segment.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((token) =>
    (token.startsWith('"') && token.endsWith('"')) ||
    (token.startsWith("'") && token.endsWith("'"))
      ? token.slice(1, -1)
      : token,
  );
}

function stripCommandWrappers(rawTokens: string[]): string[] {
  const tokens = [...rawTokens];
  while (tokens.length > 0) {
    const cleaned = tokens[0]!.replace(/^[({]+/, "");
    if (cleaned) {
      tokens[0] = cleaned;
      break;
    }
    tokens.shift();
  }
  while (tokens.length > 0) {
    const last = tokens.length - 1;
    const cleaned = tokens[last]!.replace(/[)}]+$/, "");
    if (cleaned) {
      tokens[last] = cleaned;
      break;
    }
    tokens.pop();
  }
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index += 1;
      continue;
    }
    if (token === "timeout") {
      index += 1;
      while (index < tokens.length) {
        const arg = tokens[index]!;
        if (arg.startsWith("-")) {
          index += 1;
          continue;
        }
        if (/^\d+(?:\.\d+)?[smhd]?$/.test(arg)) {
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (token === "env" || token === "command" || token === "nohup") {
      index += 1;
      continue;
    }
    break;
  }
  return tokens.slice(index);
}

function deviceCliReadOnly(tokens: string[]): boolean {
  const args = tokens.slice(1).join(" ");
  return !DEVICE_MUTATION_RE.test(args);
}

function segmentIsReadOnly(segment: string, depth: number): boolean {
  if (depth > 3) return false;
  const tokens = stripCommandWrappers(shellTokens(segment));
  if (tokens.length === 0) return true;
  if (tokens.some((token) => token === "--help" || token === "-h")) return true;
  const exe = tokens[0]!.split("/").pop() ?? tokens[0]!;
  if (exe === "bash" || exe === "sh" || exe === "zsh") {
    const flag = tokens.indexOf("-c");
    if (flag < 0) return false;
    const script = tokens[flag + 1];
    return script ? scriptIsReadOnly(script, depth + 1) : false;
  }
  if (exe === "cd" || exe === "source" || exe === "." || exe === "export" || exe === "unset") {
    return true;
  }
  if (exe === "sed") return !tokens.some((token) => token === "-i" || token.startsWith("-i"));
  if (exe === "ip") return !/\b(?:add|del|delete|set|flush|change|replace)\b/i.test(tokens.slice(1).join(" "));
  if (exe === "git") {
    const sub = tokens[1] ?? "";
    const args = tokens.slice(2).join(" ");
    if (["status", "diff", "log", "show", "grep", "ls-files", "rev-parse"].includes(sub)) {
      return true;
    }
    if (sub === "branch") {
      return !/(?:^|\s)-(?:d|D|m|M|c|C)(?:\s|$)|--(?:delete|move|copy)\b/.test(args);
    }
    if (sub === "remote") {
      return !/\b(?:add|remove|rm|rename|set-url|prune|update)\b/.test(args);
    }
    return false;
  }
  if (exe === "find") {
    return !/\s(?:-delete|-exec|-execdir|-ok)\b/.test(tokens.slice(1).join(" "));
  }
  if (["ndclish", "ndopencli", "ndshell", "adr", "adr-en", "opcli", "ndcheck", "ndhealth"].includes(exe)) {
    return deviceCliReadOnly(tokens);
  }
  if (exe === "ndservice") {
    return !/\b(?:restart|start|stop)\b/i.test(tokens.slice(1).join(" "));
  }
  if (exe === "nzt") {
    const args = tokens.slice(1).join(" ");
    if (/\bexec\b/i.test(args)) return !DEVICE_MUTATION_RE.test(args);
    return true;
  }
  if (exe === "nr") {
    return !REMOTE_MUTATION_RE.test(tokens.slice(1).join(" "));
  }
  if (exe === "npr") return false;
  if (READ_ONLY_COMMANDS.has(exe)) {
    // find -exec / awk 里的 system()/getline 写文件等极少见，按常规只读处理。
    return true;
  }
  return false;
}

function scriptIsReadOnly(script: string, depth = 0): boolean {
  const segments = splitShellSegments(script);
  if (segments.length === 0) return false;
  return segments.every((segment) => {
    const tokens = shellTokens(segment);
    // 函数定义、控制流等复杂 shell 一律按实际操作处理，避免把发送/修改误判成查看。
    const first = tokens[0] ?? "";
    if (
      first.endsWith("()") ||
      ["for", "while", "until", "if", "case", "function", "{", "}"].includes(first)
    ) {
      return false;
    }
    return segmentIsReadOnly(segment, depth);
  });
}

function isExplorationToolCall(call: ToolCall): boolean {
  if (EXPLORATION_TOOL_NAMES.has(call.name)) return true;
  if (call.name !== "bash") return false;
  let command = "";
  try {
    const parsed = JSON.parse(call.arguments) as { command?: unknown };
    if (typeof parsed.command === "string") command = parsed.command;
  } catch {
    return false;
  }
  const body = command.trim();
  if (!body) return false;
  if (ACTION_COMMAND_RE.test(body)) return false;
  // 去掉重定向到 /dev/null 后再判断是否写文件
  const withoutNull = body.replace(/2>\s*\/dev\/null|2>&1|1?>\s*\/dev\/null/g, "");
  if (/(?:^|[^>])>(?![>&])/.test(withoutNull) || />>/.test(withoutNull)) return false;
  return scriptIsReadOnly(withoutNull);
}

const MAX_CONTEXT_BYTES = TOOL_OUTPUT_MAX_BYTES;
const DEFAULT_STALE_TOOL_RESULT_TOTAL_CHARS = 10_000;
const DEFAULT_STALE_TOOL_ARG_TOTAL_CHARS = 8_000;
const MAX_STALE_TOOL_RESULT_TOTAL_CHARS = 80_000;
const MAX_STALE_TOOL_ARG_TOTAL_CHARS = 50_000;
const COMPACT_STALE_MARKER = "\n…[较早工具回显已折叠]…\n";
const COMPACT_ARG_MARKER = "\n…[参数已折叠]…\n";
/** 每轮最多立即执行的流式动作，防止模型一次吐出过长批次造成失控 */
/** 单次调用本身就代表批量执行的工具：调用后不再提示模型继续合批 */
const BATCH_NATIVE_TOOLS = new Set([
  "parallel",
  "computer_task",
  "browser_script",
  "run_script",
  "bot_delegate",
]);
/**
 * 每次任务请求首轮的临时提示：要求先想清目标与信息缺口，再把所有独立信息查询并行取齐。
 * 只存在于本次请求末尾的注入上下文，不写入历史，保持前缀缓存与持久消息干净。
 */
const INITIAL_DEEP_PLAN_HINT =
  "【先思考再并行取信息】先在内部想清楚用户最终要什么、有哪些约束、还缺哪些信息，再开始调用工具。" +
  "把第一批所有互不依赖的信息获取（读多个文件/目录/配置/状态、搜索多个位置或来源、抓多个页面、跑多条只读诊断）放在同一条回复里并行发出：" +
  "多个 tool_calls（通常 2–8 个）或一次 parallel，不要一次只取一个信息再等下一轮。" +
  "只有后一步必须依赖前一步结果时才拆轮；同一依赖链能安全合并进一条 bash/脚本时不要拆成多次往返。";
const MAX_STREAM_ACTIONS = 8;
/** 工具图片注入消息的标记；快照时跳过，避免历史里留下无图占位 */
const IMAGE_TOOL_MESSAGE_PREFIX = "[tool-image] ";
/** 追加在请求末尾的本轮动态上下文消息前缀；不写入持久历史，保持前缀缓存稳定 */
export const INJECTED_CONTEXT_PREFIX = "以下是系统注入的上下文（非用户原话，仅用于本轮参考）：\n";

export class AgentRuntime {
  private readonly provider: Provider;
  private model: string;
  private readonly modelName: string;
  private readonly fallbackProvider: Provider | undefined;
  private readonly fallbackModel: string | undefined;
  private readonly fallbackModelName: string | undefined;
  private readonly onUsage: ((call: UsageCall) => void) | undefined;
  /** 当前 run 的用量收集器；computer_task/fast-vision 等外部调用通过它并入主轮 */
  private activeUsageRecorder: ((call: UsageCall) => void) | undefined;
  private readonly authFallbackProvider: Provider | undefined;
  private readonly tools: ToolRegistry;
  private readonly systemPrompt: string;
  private readonly workspace: string;
  private readonly maxSteps: number;
  private readonly maxToolCalls: number;
  private maxContextChars: number;
  private readonly maxRequestImages: number;
  private readonly trimEnabled: boolean;
  private readonly keepRecentToolResults: number;
  private readonly staleToolResultChars: number;
  private readonly staleToolResultTotalChars: number;
  private readonly staleToolArgChars: number;
  private readonly staleToolArgTotalChars: number;
  private readonly temperature: number | undefined;
  private readonly maxTokens: number | undefined;
  private reasoningEffort: ReasoningEffort | undefined;
  private adaptiveReasoning = false;
  /** 自适应模式下本轮固定使用的思考强度；整轮不切换，避免打掉前缀缓存 */
  private turnReasoningEffort: ReasoningEffort | undefined;
  /** 上一轮自适应选择的强度；“继续”类消息沿用，减少跨轮缓存分区切换 */
  private lastAdaptiveEffort: ReasoningEffort | undefined;
  private readonly logger: ((event: Record<string, unknown>) => void) | undefined;
  private readonly approveTool:
    | ((request: {
        tool: import("../types.ts").Tool;
        input: unknown;
        ctx: ToolContext;
      }) => Promise<boolean>)
    | undefined;
  private readonly streamActionLine: RuntimeOptions["streamActionLine"];
  private readonly localCommand: RuntimeOptions["localCommand"];
  private readonly userInterrupt: RuntimeOptions["userInterrupt"];
  private readonly concurrentStreamActions: boolean;
  private readonly streamDoneLine: RuntimeOptions["streamDoneLine"];
  private readonly streamPlannerLoop: boolean;
  private readonly beforeRun: RuntimeOptions["beforeRun"];
  private readonly compactInTurn: RuntimeOptions["compactInTurn"];
  private generation = 0;
  private messages: Message[];
  /** parallel 等元工具发起的子调用序号（用于生成稳定 callId 与日志） */
  private nestedCallSeq = 0;
  /** 宿主注入：返回当前排队的用户插话；每次模型步前拉取 */
  private userMessageSource: (() => string[]) | undefined;
  /**
   * 后台事件（委派回填、异步事件、通知）到达时可能正卡在一批 tool_calls 中间。
   * 这类 user 消息要等本批 tool 结果全部写完再插入，否则 OpenAI 兼容协议会
   * 以「tool_calls 后面的 tool 消息数量不足」直接返回 400。
   */
  private deferredContextMessages: Message[] = [];
  private contextSummary = "";
  /** 结构化会话状态（当前事务/约定/下一步）；由宿主写入，只注入请求不改历史 */
  private contextState = "";
  /** 生效的长期按键事实（persistent 优先）；由宿主写入，只注入请求不改历史 */
  private contextFacts = "";
  /** 当前轮动态上下文：只前置到本轮 user 消息，不改历史消息 */
  private dynamicContext = "";
  /** 按需加载工具组带来的提示词；只注入请求，不改历史消息 */
  private toolContext = "";
  /** 多步单发 bash 时的临时效率提示；只注入当前请求，不写入历史 */
  private efficiencyHint = "";
  /** 溢出恢复：本轮临时丢弃全部历史图片 / 按比例收缩历史 */
  private dropAllImages = false;
  private shrinkFraction: number | undefined;
  /** 当前轮 user 消息在 messages 中的位置；动态上下文只作用于这条消息 */
  private turnUserIndex = -1;

  constructor(options: RuntimeOptions) {
    this.provider = options.provider;
    this.model = options.model;
    this.modelName = options.modelName?.trim() || options.model;
    this.fallbackProvider = options.fallbackProvider;
    this.fallbackModel = options.fallbackModel;
    this.fallbackModelName = options.fallbackModelName?.trim() || undefined;
    this.onUsage = options.onUsage;
    this.authFallbackProvider = options.authFallbackProvider;
    this.tools = options.tools;
    this.systemPrompt = options.systemPrompt;
    this.workspace = options.workspace;
    this.maxSteps = options.maxSteps ?? 16;
    this.maxToolCalls = options.maxToolCalls ?? 32;
    this.maxContextChars = options.maxContextChars ?? 200_000;
    this.maxRequestImages = Math.max(0, Math.floor(options.maxRequestImages ?? 2));
    this.trimEnabled = options.trimHistory ?? true;
    this.keepRecentToolResults = Math.max(0, Math.floor(options.keepRecentToolResults ?? 16));
    this.staleToolResultChars = Math.max(200, Math.floor(options.staleToolResultChars ?? 1_200));
    this.staleToolResultTotalChars = Math.max(
      1_000,
      Math.floor(
        options.staleToolResultTotalChars ??
          Math.min(
            MAX_STALE_TOOL_RESULT_TOTAL_CHARS,
            Math.max(
              DEFAULT_STALE_TOOL_RESULT_TOTAL_CHARS,
              Math.floor(this.maxContextChars * 0.08),
            ),
          ),
      ),
    );
    this.staleToolArgChars = Math.max(0, Math.floor(options.staleToolArgChars ?? 1_200));
    this.staleToolArgTotalChars = Math.max(
      1_000,
      Math.floor(
        options.staleToolArgTotalChars ??
          Math.min(
            MAX_STALE_TOOL_ARG_TOTAL_CHARS,
            Math.max(
              DEFAULT_STALE_TOOL_ARG_TOTAL_CHARS,
              Math.floor(this.maxContextChars * 0.05),
            ),
          ),
      ),
    );
    this.temperature = options.temperature;
    this.maxTokens = options.maxTokens;
    this.reasoningEffort = options.reasoningEffort;
    this.adaptiveReasoning = options.adaptiveReasoning === true;
    this.logger = options.logger;
    this.approveTool = options.approveTool;
    this.streamActionLine = options.streamActionLine;
    this.localCommand = options.localCommand;
    this.userInterrupt = options.userInterrupt;
    this.concurrentStreamActions = options.concurrentStreamActions === true;
    this.streamDoneLine = options.streamDoneLine;
    this.streamPlannerLoop = options.streamPlannerLoop === true;
    this.beforeRun = options.beforeRun;
    this.compactInTurn = options.compactInTurn;
    this.messages = [{ role: "system", content: this.systemPrompt }];
  }

  /** 把已开始的流式动作事件按「先调用后结果」顺序补发到事件流 */
  private *flushStreamActions(
    tasks: StreamActionTask[],
    results: string[],
    generation: number,
  ): Generator<RunEvent> {
    for (const task of tasks) {
      if (this.generation !== generation) return;
      if (!task.emittedCall) {
        task.emittedCall = true;
        yield { type: "tool_call", call: task.call };
      }
      if (task.settled && !task.emittedResult) {
        task.emittedResult = true;
        const result = task.settled;
        yield { type: "tool_result", call: task.call, result };
        results.push(
          `[${task.line}] ${result.ok ? result.content : (result.error?.message ?? result.content)}`,
        );
      }
    }
  }

  reset(): void {
    this.generation += 1;
    this.messages = [{ role: "system", content: this.systemPrompt }];
    this.deferredContextMessages = [];
    this.contextSummary = "";
    this.contextState = "";
    this.contextFacts = "";
    this.dynamicContext = "";
    this.toolContext = "";
    this.efficiencyHint = "";
    this.dropAllImages = false;
    this.shrinkFraction = undefined;
    this.turnUserIndex = -1;
    this.turnReasoningEffort = undefined;
    this.lastAdaptiveEffort = undefined;
  }

  setModel(model: string): void {
    const next = model.trim();
    if (next) this.model = next;
  }

  /** 把子代理/外部模型调用并入当前正在执行的回合（没有活动回合时忽略）。 */
  recordExternalUsage(call: UsageCall): void {
    this.activeUsageRecorder?.(call);
  }

  setReasoningEffort(effort: ReasoningEffort | undefined): void {
    this.reasoningEffort = effort;
  }

  /** 开启后每步按阶段选择思考强度：规划/纠错/停滞 high，常规执行 low。 */
  setAdaptiveReasoning(enabled: boolean): void {
    this.adaptiveReasoning = enabled;
  }

  /**
   * 自适应模式按轮决定思考强度，整轮保持不变。
   * DeepSeek / OpenCode Go 的前缀缓存按 reasoning_effort 分区：同一轮里 high/low
   * 来回切会让整段历史缓存反复失效，成本反而更高。只有简单/短消息用 low，
   * 复杂任务用 high；“继续”沿用上一轮强度，减少跨轮重新预热缓存。
   */
  private chooseAdaptiveEffort(input: string): ReasoningEffort {
    const text = input.trim();
    const head = text.slice(0, 800);
    if (
      this.lastAdaptiveEffort &&
      /^(继续|接着做?|接着|continue|go on|keep going)[。.!！…\s]*$/i.test(head)
    ) {
      return this.lastAdaptiveEffort;
    }
    const complex =
      text.length >= 160 ||
      /(排查|定位|根因|调试|debug|重构|refactor|架构|设计|规划|方案|分析|复盘|实现|修复|迁移|优化|编译|部署|算法|并发|死锁|报错|异常|审查|review|audit)/i.test(
        head,
      );
    const effort: ReasoningEffort = complex ? "high" : "low";
    this.lastAdaptiveEffort = effort;
    return effort;
  }

  /** 当前轮应传给模型的思考强度（自适应模式整轮一致） */
  private activeReasoningEffort(): ReasoningEffort | undefined {
    if (!this.adaptiveReasoning) return this.reasoningEffort;
    return this.turnReasoningEffort ?? "low";
  }

  /** 每 Bot 可调上下文预算；下一次模型步的 trimHistory 立即生效 */
  setContextChars(chars: number): void {
    if (!Number.isFinite(chars)) return;
    this.maxContextChars = Math.max(1_000, Math.floor(chars));
  }

  /** 摘要 / 会话状态 / 长期事实 / 动态上下文 / 工具提示词都会拼进请求，计入上下文用量 */
  contextOverheadChars(): number {
    return (
      this.contextSummary.length +
      this.contextState.length +
      this.contextFacts.length +
      this.dynamicContext.length +
      this.toolContext.length
    );
  }

  /** 延迟加载工具组的提示词（如 OpenUI 规范）：只随请求注入，不写入会话历史 */
  setToolPromptContext(text: string | undefined): void {
    this.toolContext = text?.trim() ?? "";
  }

  appendToolPromptContext(text: string): void {
    const next = text.trim();
    if (!next) return;
    this.toolContext = this.toolContext ? this.toolContext + "\n\n" + next : next;
  }

  /** 当前发给模型的工具 schema 字符总量（随延迟加载变化） */
  toolSchemaChars(): number {
    return this.tools
      .schemas()
      .reduce((sum, schema) => sum + JSON.stringify(schema).length + 16, 0);
  }

  /** 运行中插话：宿主负责排队与持久化，runtime 在每个模型步前拉取并入上下文 */
  setUserMessageSource(source: (() => string[]) | undefined): void {
    this.userMessageSource = source;
  }

  private drainQueuedUserMessages(): boolean {
    if (!this.userMessageSource) return false;
    const queued = this.userMessageSource();
    let added = false;
    for (const content of queued) {
      if (!content.trim()) continue;
      this.messages.push({ role: "user", content });
      added = true;
    }
    return added;
  }

  /** 压缩后的历史摘要，附在当前 user 消息里，不放进 system 前缀 */
  setContextSummary(summary: string | undefined): void {
    this.contextSummary = summary?.trim() ?? "";
  }

  /** 结构化会话状态，附在当前 user 消息里；重建窗口后仍然生效 */
  setSessionState(state: string | undefined): void {
    this.contextState = state?.trim() ?? "";
  }

  /** 生效的长期事实，附在当前 user 消息里；已撤销的事实不得传入 */
  setPersistentFacts(facts: string | undefined): void {
    this.contextFacts = facts?.trim() ?? "";
  }

  /**
   * 当前轮动态上下文；存在时优先于 contextSummary/State/Facts，
   * 且只前置到本轮 user 消息，不改历史消息，从而 preserve 共享前缀。
   */
  setDynamicContext(text: string | undefined): void {
    this.dynamicContext = text?.trim() ?? "";
  }

  getMessages(): readonly Message[] {
    return this.messages;
  }

  snapshotMessages(): Message[] {
    // 图片是 base64 data URL，不写进会话快照；历史只保留文本与工具调用
    return this.messages
      .filter((message) => !(message.role === "user" && message.content.startsWith(IMAGE_TOOL_MESSAGE_PREFIX)))
      .map(({ images: _images, ...message }) => ({
        ...message,
        toolCalls: message.toolCalls?.map((call) => ({ ...call })),
      }));
  }

  /** 后台事件注入：让下一轮模型能看到异步委派结果，不触发模型调用 */
  appendContextMessage(message: Message): void {
    // 一批工具调用尚未回填完时，先挂起：直接插 user 消息会切断
    // assistant.tool_calls 与 tool 结果的相邻关系，下一轮请求必被上游 400。
    if (this.hasOpenToolCallGroup()) {
      this.deferredContextMessages.push({ ...message });
      return;
    }
    this.messages.push({ ...message });
  }

  /** 末尾是否还有未回填完的 assistant.tool_calls 批 */
  private hasOpenToolCallGroup(): boolean {
    for (let index = this.messages.length - 1; index >= 0; index -= 1) {
      const message = this.messages[index];
      if (!message) continue;
      if (message.role === "tool") continue;
      if (message.role !== "assistant" || !message.toolCalls?.length) return false;
      const ids = new Set(message.toolCalls.map((call) => call.id));
      for (let next = index + 1; next < this.messages.length; next += 1) {
        const result = this.messages[next];
        if (result?.role !== "tool") break;
        if (result.toolCallId) ids.delete(result.toolCallId);
      }
      return ids.size > 0;
    }
    return false;
  }

  private flushDeferredContextMessages(): void {
    if (this.deferredContextMessages.length === 0) return;
    this.messages.push(...this.deferredContextMessages);
    this.deferredContextMessages = [];
  }

  /** 用持久化消息恢复上下文；system prompt 始终以当前实例为准，避免重复 */
  restoreMessages(messages: readonly Message[]): void {
    // 恢复上下文意味着 discard 中断轮次的挂起注入：它们属于旧会话，
    // 不清空会在下一轮开头突然冒出，且位置已经失去 tool 批次上下文。
    this.deferredContextMessages = [];
    const system = this.messages[0];
    const restored = messages
      .filter((message) => message.role !== "system")
      .map((message) => ({
        ...message,
        toolCalls: message.toolCalls?.map((call) => ({ ...call })),
      }));
    this.messages = system ? [system, ...restored] : restored;
  }

  async *run(
    input: string,
    signal: AbortSignal,
    images?: ImageInput[],
  ): AsyncIterable<RunEvent> {
    const turnId = `cli-${randomUUID()}`;
    const runId = `cli-${randomUUID()}`;
    const runGeneration = ++this.generation;
    this.turnUserIndex = this.messages.length;
    this.dropAllImages = false;
    this.shrinkFraction = undefined;
    this.efficiencyHint = "";
    this.beforeRun?.(input);
    this.messages.push({
      role: "user",
      content: input,
      ...(images && images.length > 0 ? { images } : {}),
    });
    const fastCall = this.localCommand?.(input.trim());
    if (fastCall) {
      const call: ToolCall = {
        id: `local-${turnId}`,
        name: fastCall.name,
        arguments: JSON.stringify(fastCall.input ?? {}),
      };
      yield { type: "tool_call", call };
      const result = await this.executeTool(call, { turnId, runId, signal });
      yield { type: "tool_result", call, result };
      const summary = result.ok ? result.content : `本地命令失败：${result.error?.message ?? result.content}`;
      this.messages.push({ role: "assistant", content: summary });
      yield { type: "text", delta: summary };
      yield { type: "done", stopReason: "end" };
      return;
    }
    try {
    // 旧工具回显只在回合开始时折叠一次；回合内重复改写历史会持续打掉前缀缓存。
    this.pruneStaleToolResults();
    let toolCalls = 0;
    let turnUsage: Usage = { inputTokens: 0, outputTokens: 0 };
    const usageCalls: UsageCall[] = [];
    let hasUsage = false;
    let activeProvider = this.provider;
    let activeModel = this.model;
    let activeModelName = this.modelName;
    let fallbackUsed = false;
    let authFallbackUsed = false;
    // 通用 400 保底：整轮只重建一次历史请求，避免畸形历史反复触发 400 又反复重试。
    let historyRebuilt = false;
    let overflowMinimalUsed = false;
    let overflowShrinkIndex = -1;
    let overflowCompacted = false;
    let lastStepCalls: ToolCall[] = [];
    let singleCallStreak = 0;
    let consecutiveExploreCalls = 0;
    let blockedExploreSteps = 0;
    if (this.adaptiveReasoning) {
      this.turnReasoningEffort = this.chooseAdaptiveEffort(input);
    } else {
      this.turnReasoningEffort = undefined;
    }
    const recordCall = (call: UsageCall): void => {
      const usage = normalizeUsage(call.usage);
      const model = call.model?.trim() || this.modelName;
      const at =
        typeof call.at === "number" && Number.isFinite(call.at) && call.at > 0
          ? Math.floor(call.at)
          : Date.now();
      const normalized: UsageCall = { model, at, usage };
      usageCalls.push(normalized);
      turnUsage = mergeUsage(turnUsage, usage);
      hasUsage = true;
      this.onUsage?.(normalized);
    };
    const recordUsage = (usage: Usage, modelName = activeModelName, at = Date.now()): void => {
      recordCall({ model: modelName, at, usage });
    };
    const usagePayload = (): { usage?: Usage; usageCalls?: UsageCall[] } => ({
      ...(hasUsage ? { usage: turnUsage } : {}),
      ...(usageCalls.length > 0 ? { usageCalls: [...usageCalls] } : {}),
    });
    this.activeUsageRecorder = recordCall;

    for (let step = 1; step <= this.maxSteps; step += 1) {
      if (signal.aborted) {
        yield { type: "error", message: "aborted", code: "ABORTED", ...usagePayload() };
        return;
      }
      this.flushDeferredContextMessages();
      this.drainQueuedUserMessages();
      yield { type: "step", index: step };
      if (this.trimEnabled) this.trimHistory();
      // 弱模型经常把可批处理的步骤拆成多轮单发，模型往返才是任务慢的主因。
      // 上一轮只调用了 1 个非批量工具时，立刻在本次请求里提示同回复多发 tool_calls / parallel；
      // 连续多轮单发时升级提示，临时注入、不写入历史。
      const lastCall = lastStepCalls.length === 1 ? lastStepCalls[0] : undefined;
      const singleNonBatchCall = Boolean(lastCall && !BATCH_NATIVE_TOOLS.has(lastCall.name));
      if (lastStepCalls.length > 0) {
        singleCallStreak = singleNonBatchCall ? singleCallStreak + 1 : 0;
      }
      const initialPlanHint =
        step === 1 && this.tools.schemas().length > 0 ? INITIAL_DEEP_PLAN_HINT : "";
      const batchHint =
        singleNonBatchCall && step < this.maxSteps
          ? singleCallStreak >= 2
            ? `【执行效率提示·批量】已连续 ${singleCallStreak} 轮每次只调用 1 个工具（${lastCall!.name}），模型请求轮数会明显增加。` +
              "先想清楚还缺哪些信息，再把剩余互不依赖的读取/写入/查询/命令在本次回复里一次发出多个 tool_calls（建议 2–8 个）或调用 parallel；" +
              "同一串命令、等待与轮询合并进一次 bash。只有必须等待上一步结果时才拆到下一轮；能一次完成就不要继续单发。"
            : `【执行效率提示·批量】上一步只调用了 1 个工具（${lastCall!.name}）；先想清楚还缺哪些独立信息，再在本次回复里一次发出多个 tool_calls（建议 2–8 个）或调用 parallel，` +
              "把多步合并到同一请求，减少 AI 请求轮数。只有必须等待上一步结果时才拆到下一轮。"
          : "";
      const exploreHint =
        consecutiveExploreCalls >= EXPLORATION_NUDGE_AT
          ? `【停滞警告】本轮已连续 ${consecutiveExploreCalls} 次只读查看/检索资料，尚未执行任何实际操作或修改。` +
            "资料已经够用：立即停止继续翻文档/列目录/重复读文件，直接用已有信息执行用户任务（运行脚本、下发命令、发报文、写文件），或直接给出结论并说明缺什么。"
          : "";
      this.efficiencyHint = [initialPlanHint, batchHint, exploreHint].filter(Boolean).join("\n");
      // 自适应思考强度整轮固定为同一档，保证请求前缀与缓存分区稳定。
      const stepReasoningEffort = this.activeReasoningEffort();
      if (this.adaptiveReasoning) {
        this.logger?.({
          event: "reasoning.effort",
          step,
          effort: stepReasoningEffort,
          reason: "turn",
        });
      }

      let text = "";
      const calls: ToolCall[] = [];
      let finish: StopReason = "end";
      let attempt = 0;
      let sawOutput = false;
      let streamedCount = 0;
      let streamDone = false;
      const streamedResults: string[] = [];

      while (true) {
        text = "";
        calls.length = 0;
        finish = "end";
        sawOutput = false;
        streamedResults.length = 0;
        streamDone = false;
        const streamTasks: StreamActionTask[] = [];
        let streamBuffer = "";
        const self = this;
        const handleStreamLine = async function* (
          line: string,
        ): AsyncGenerator<RunEvent, boolean> {
          if (self.streamDoneLine?.(line)) {
            streamDone = true;
            return true;
          }
          const parsed = self.streamActionLine?.(line);
          if (!parsed) return true;
          if (signal.aborted) {
            yield { type: "error", message: "aborted", code: "ABORTED", ...usagePayload() };
            return false;
          }
          if (streamedCount >= MAX_STREAM_ACTIONS || toolCalls + streamedCount >= self.maxToolCalls) {
            yield { type: "error", message: "tool call budget exceeded", code: "TOOL_BUDGET", ...usagePayload() };
            return false;
          }
          if (self.userInterrupt && (await self.userInterrupt())) {
            yield { type: "error", message: "用户已接管电脑操作", code: "INTERRUPTED", ...usagePayload() };
            return false;
          }
          const call: ToolCall = {
            id: `stream-${step}-${++streamedCount}`,
            name: parsed.name,
            arguments: JSON.stringify(parsed.input ?? {}),
          };
          self.logger?.({ event: "stream_action", line, tool: parsed.name });
          if (self.concurrentStreamActions) {
            const task: StreamActionTask = {
              call,
              line,
              promise: (async () => {
                try {
                  return await self.executeTool(call, { turnId, runId, signal });
                } catch (error) {
                  return {
                    ok: false,
                    content: error instanceof Error ? error.message : String(error),
                    error: { code: "INTERNAL", message: "流式动作执行失败", retryable: false },
                  } satisfies ToolResult;
                }
              })(),
            };
            void task.promise.then((result) => { task.settled = result; });
            streamTasks.push(task);
          } else {
            yield { type: "tool_call", call };
            const result = await self.executeTool(call, { turnId, runId, signal });
            if (self.generation !== runGeneration) return true;
            yield { type: "tool_result", call, result };
            streamedResults.push(
              `[${line}] ${result.ok ? result.content : (result.error?.message ?? result.content)}`,
            );
          }
          return true;
        };

        try {
          const request = {
            model: activeModel,
            messages: this.requestMessages(historyRebuilt || overflowMinimalUsed, this.shrinkFraction),
            tools: this.tools.schemas(),
            temperature: this.temperature,
            maxTokens: this.maxTokens,
            ...(stepReasoningEffort ? { reasoningEffort: stepReasoningEffort } : {}),
            signal,
          };

          for await (const event of activeProvider.complete(request)) {
            if (event.type === "usage") {
              recordUsage(event.usage);
              continue;
            }
            if (event.type === "done") {
              finish = event.stopReason;
              continue;
            }
            if (event.type === "text" || event.type === "thinking") {
              sawOutput = true;
            }
            if (event.type === "text") {
              text += event.delta;
              if (this.streamActionLine) {
                streamBuffer += event.delta;
                let newline = streamBuffer.indexOf("\n");
                while (newline >= 0) {
                  const line = streamBuffer.slice(0, newline).trim();
                  streamBuffer = streamBuffer.slice(newline + 1);
                  newline = streamBuffer.indexOf("\n");
                  if (!line) continue;
                  if (!(yield* handleStreamLine(line))) return;
                }
              }
            }
            if (event.type === "tool_call") calls.push(event.call);
            yield event;
            if (this.concurrentStreamActions && streamTasks.length) {
              yield* this.flushStreamActions(streamTasks, streamedResults, runGeneration);
            }
          }
          // 模型最后一行可能没有换行结尾，流结束时也要落地
          if (this.streamActionLine && streamBuffer.trim()) {
            const line = streamBuffer.trim();
            streamBuffer = "";
            if (!(yield* handleStreamLine(line))) return;
          }
          if (streamTasks.length) {
            await Promise.all(streamTasks.map((task) => task.promise));
            yield* this.flushStreamActions(streamTasks, streamedResults, runGeneration);
          }
          break;
        } catch (error) {
          // 上下文溢出：先丢图片 → 按比例收缩历史（保留 recent turns 整轮）→ 最小请求 → 报错。
          // 只在尚未输出任何内容时重试，避免把半截回答重复发给用户。
          if (
            error instanceof ProviderError &&
            error.code === "CONTEXT_OVERFLOW" &&
            !sawOutput &&
            !signal.aborted
          ) {
            if (!overflowCompacted && this.compactInTurn) {
              overflowCompacted = true;
              try {
                const compacted = await this.compactInTurn(this.messages);
                if (compacted && compacted.tail.length > 0) {
                  const system = this.messages[0]?.role === "system" ? this.messages[0] : undefined;
                  const currentUser =
                    this.turnUserIndex >= 0 ? this.messages[this.turnUserIndex] : undefined;
                  const next = system ? [system, ...compacted.tail] : [...compacted.tail];
                  let userIndex = currentUser ? next.indexOf(currentUser) : -1;
                  if (userIndex < 0) {
                    for (let index = next.length - 1; index >= 0; index -= 1) {
                      if (next[index]?.role === "user") {
                        userIndex = index;
                        break;
                      }
                    }
                  }
                  this.messages = next;
                  this.turnUserIndex = userIndex;
                  this.setContextSummary(compacted.summary);
                  attempt = 0;
                  this.logger?.({
                    event: "provider.context_overflow.recover",
                    action: "compact",
                    summaryChars: compacted.summary.length,
                    retainedMessages: compacted.tail.length,
                  });
                  continue;
                }
              } catch (compactError) {
                this.logger?.({
                  event: "provider.context_overflow.recover",
                  action: "compact_failed",
                  error: compactError instanceof Error ? compactError.message : String(compactError),
                });
              }
            }
            if (!this.dropAllImages && this.messages.some((message) => message.images?.length)) {
              this.dropAllImages = true;
              attempt = 0;
              this.logger?.({ event: "provider.context_overflow.recover", action: "drop_images" });
              continue;
            }
            const shrinkSteps = [0.85, 0.7, 0.5, 0.35];
            if (overflowShrinkIndex < shrinkSteps.length - 1) {
              overflowShrinkIndex += 1;
              this.shrinkFraction = shrinkSteps[overflowShrinkIndex]!;
              attempt = 0;
              this.logger?.({
                event: "provider.context_overflow.recover",
                action: "shrink",
                fraction: this.shrinkFraction,
              });
              continue;
            }
            if (!overflowMinimalUsed) {
              overflowMinimalUsed = true;
              overflowShrinkIndex = shrinkSteps.length - 1;
              attempt = 0;
              this.logger?.({ event: "provider.context_overflow.recover", action: "minimal" });
              continue;
            }
            yield {
              type: "error",
              message: "上下文超出模型窗口，已压缩/截断仍失败。",
              code: "CONTEXT_OVERFLOW",
              retryable: false,
              ...usagePayload(),
            };
            return;
          }
          // 通用 400 保底：历史里若有畸形/超长消息会被上游判 400。尚未输出时
          // 把请求重建为 system + 当前轮 user 的最小版本重试一次；内容拦截单独走改写。
          // 整轮只允许一次，重建后仍 400 就按正常错误上报，不反复重试。
          if (
            error instanceof ProviderError &&
            error.status === 400 &&
            error.code !== "CONTENT_BLOCKED" &&
            !sawOutput &&
            !historyRebuilt &&
            !signal.aborted
          ) {
            historyRebuilt = true;
            attempt = 0;
            this.logger?.({ event: "provider.history_rebuild", status: 400 });
            continue;
          }
          // 鉴权失败保底：主 key 返回 401 且尚未输出时，切到同一模型的 vault 备用 key 重试。
          // 模型不变，只换鉴权；整轮只切一次，避免坏 key 循环。
          if (
            error instanceof ProviderError &&
            error.status === 401 &&
            !sawOutput &&
            !authFallbackUsed &&
            !signal.aborted &&
            this.authFallbackProvider
          ) {
            authFallbackUsed = true;
            activeProvider = this.authFallbackProvider;
            attempt = 0;
            this.logger?.({ event: "provider.auth_fallback" });
            continue;
          }
          // 主模型失败且尚未输出任何内容：切到备用模型，避免把半截回答重复给用户
          if (
            !sawOutput &&
            !fallbackUsed &&
            this.fallbackProvider &&
            error instanceof ProviderError
          ) {
            fallbackUsed = true;
            activeProvider = this.fallbackProvider;
            activeModel = this.fallbackModel?.trim() || this.model;
            activeModelName = this.fallbackModelName ?? activeModel;
            attempt = 0;
            this.logger?.({ event: "provider.fallback", model: activeModel });
            continue;
          }
          attempt += 1;
          const retryable = error instanceof ProviderError ? error.retryable : false;
          // Provider 已归类的错误（如 CONTENT_BLOCKED）透传，其余统一为 PROVIDER_ERROR
          const code =
            error instanceof ProviderError && error.code ? error.code : "PROVIDER_ERROR";
          if (sawOutput || attempt >= 3 || signal.aborted || !retryable) {
            yield {
              type: "error",
              message: error instanceof Error ? error.message : String(error),
              code,
              retryable,
              ...(error instanceof ProviderError && error.blockedKeyword
                ? { blockedKeyword: error.blockedKeyword }
                : {}),
              ...(error instanceof ProviderError && error.blockedDetail
                ? { blockedDetail: error.blockedDetail }
                : {}),
              ...(error instanceof ProviderError && Number.isFinite(error.status)
                ? { httpStatus: error.status }
                : {}),
              ...usagePayload(),
            };
            return;
          }
          this.logger?.({ event: "provider.retry", attempt, error: String(error) });
          await delay(300 * 2 ** attempt);
        }
      }

      if (calls.length === 0) {
        this.messages.push({ role: "assistant", content: text });
        if (streamedResults.length) {
          this.messages.push({
            role: "user",
            content: "流式动作结果：\n" + streamedResults.join("\n"),
          });
        }
        // 最后一步之后到达的插话：不要结束 Turn，带进下一轮
        if (this.drainQueuedUserMessages()) continue;
        // 行式动作模式：带着本轮观察结果继续 planner 循环，直到模型输出 done 或用尽步数
        if (
          this.streamPlannerLoop &&
          !streamDone &&
          streamedResults.length > 0 &&
          step < this.maxSteps
        ) {
          continue;
        }
        yield { type: "done", stopReason: finish, ...usagePayload() };
        return;
      }

      this.messages.push({ role: "assistant", content: text, toolCalls: calls });
      lastStepCalls = calls;

      // 只读查资料/翻目录的死循环护栏：连续多步没有实际执行就注入警告，
      // 超过上限后暂停执行只读工具，逼模型直接行动或收尾，避免拖到 200 次工具预算耗尽。
      const allExploration = calls.every((call) => isExplorationToolCall(call));
      if (allExploration) {
        consecutiveExploreCalls += calls.length;
        if (consecutiveExploreCalls > EXPLORATION_BLOCK_AT) {
          blockedExploreSteps += 1;
          const abort = blockedExploreSteps >= 2;
          const notice = abort
            ? `ERROR NO_PROGRESS: 本轮已连续 ${consecutiveExploreCalls} 次只读查看/检索资料，未执行任何实际操作，已中止空转。请直接用已有信息执行任务或说明缺什么。`
            : `ERROR NO_PROGRESS: 本轮已连续 ${consecutiveExploreCalls} 次只读查看/检索资料，已暂停继续读取资料。不要再查文档/列目录；请立即执行实际操作（运行脚本、下发命令、写文件、发报文）或直接给出结论。`;
          const blocked: ToolResult = {
            ok: false,
            content: notice,
            error: {
              code: "NO_PROGRESS",
              message: "too many consecutive read-only tool calls",
              retryable: false,
            },
          };
          for (const call of calls) {
            this.messages.push({
              role: "tool",
              toolCallId: call.id,
              content: formatToolMessage(blocked),
            });
            yield { type: "tool_result", call, result: blocked };
          }
          if (abort) {
            yield* this.budgetSummary(
              activeProvider,
              activeModel,
              "NO_PROGRESS",
              signal,
              recordUsage,
            );
            yield {
              type: "error",
              message:
                `连续 ${consecutiveExploreCalls} 次只读查看未执行任何实际操作，已中止本轮以免空转；` +
                "请直接执行任务，或给出更明确的下一步指令。",
              code: "NO_PROGRESS",
              retryable: false,
              ...usagePayload(),
            };
            return;
          }
          continue;
        }
      } else {
        consecutiveExploreCalls = 0;
        blockedExploreSteps = 0;
      }

      // 图片必须等这一批 tool_calls 的所有 tool 结果都写完后才能插入：
      // OpenAI 兼容协议（DeepSeek 等）要求 assistant.tool_calls 后面紧跟每个 call_id 的 tool 消息，
      // 中途插入 user 图片消息会让下一次请求直接 400。
      const deferredImages: Message[] = [];
      // 同一批里互不依赖、可并发的工具调用一起执行（PTC / parallel tool calling）：
      // 模型一次返回多个 tool_call 时，只读/idempotent 工具（以及显式 parallelSafe 的 bash）
      // 并发运行；有写操作/需要审批/预算不足时退回串行，保证顺序与权限语义不变。
      if (
        calls.length > 1 &&
        this.canRunParallelBatch(calls) &&
        toolCalls + calls.length <= this.maxToolCalls
      ) {
        if (signal.aborted) {
          this.fillPending(calls, "ABORTED", "aborted");
          yield { type: "error", message: "aborted", code: "ABORTED", ...usagePayload() };
          return;
        }
        toolCalls += calls.length;
        const results: Array<{ call: ToolCall; result: ToolResult }> = new Array(calls.length);
        const pending = new Map<number, Promise<{ call: ToolCall; result: ToolResult }>>();
        // 同资源键（如同一路径的 read/write/edit）按调用顺序串行，其余独立调用继续并发。
        const pendingByKey = new Map<string, Promise<unknown>>();
        calls.forEach((call, position) => {
          const run = () =>
            this.executeTool(call, { turnId, runId, signal }, true)
              .then((result) => ({ call, result }))
              // 单个调用出现预期外异常时转成失败结果，不能让整批 Promise.race 拒绝并丢失其余结果。
              .catch((error: unknown) => ({
                call,
                result: {
                  ok: false,
                  content: error instanceof Error ? error.message : String(error),
                  error: { code: "INTERNAL", message: "tool failed", retryable: false },
                },
              }));
          let key: string | undefined;
          const tool = this.tools.get(call.name);
          if (tool?.parallelKey) {
            try {
              const input = call.arguments ? JSON.parse(call.arguments) : {};
              key = tool.parallelKey(input) || undefined;
            } catch {
              key = undefined;
            }
          }
          const previous = key ? pendingByKey.get(key) : undefined;
          const task = previous ? previous.then(run, run) : run();
          if (key) pendingByKey.set(key, task);
          pending.set(position, task);
        });
        // 先完成先回传事件（界面与日志能立即看到进度），消息仍按原调用顺序写入历史。
        while (pending.size > 0) {
          const item = await Promise.race(
            [...pending.entries()].map(([position, task]) =>
              task.then((settled) => ({ position, settled })),
            ),
          );
          pending.delete(item.position);
          results[item.position] = item.settled;
          yield {
            type: "tool_result",
            call: item.settled.call,
            result: item.settled.result,
          };
        }
        for (const { call, result } of results) {
          this.messages.push({
            role: "tool",
            toolCallId: call.id,
            content: formatToolMessage(result),
          });
          // 工具读到的图片必须放进 user 消息：OpenAI 兼容协议只在 user 消息里
          // 识别 image_url，tool 消息带图片会被丢弃，模型永远看不到。
          if (result.images?.length) {
            deferredImages.push({
              role: "user",
              content: IMAGE_TOOL_MESSAGE_PREFIX + `${call.name} 读取的图片`,
              images: result.images,
            });
          }
        }
      } else {
        for (let index = 0; index < calls.length; index += 1) {
          const call = calls[index];
          if (signal.aborted) {
            this.fillPending(calls.slice(index), "ABORTED", "aborted");
            yield { type: "error", message: "aborted", code: "ABORTED", ...usagePayload() };
            return;
          }
          if (toolCalls >= this.maxToolCalls) {
            this.fillPending(calls.slice(index), "TOOL_BUDGET", "tool call budget exceeded");
            yield* this.budgetSummary(activeProvider, activeModel, "TOOL_BUDGET", signal, recordUsage);
            yield { type: "error", message: "tool call budget exceeded", code: "TOOL_BUDGET", ...usagePayload() };
            return;
          }
          toolCalls += 1;

          const result = await this.executeTool(call, { turnId, runId, signal }, true);
          this.messages.push({
            role: "tool",
            toolCallId: call.id,
            content: formatToolMessage(result),
          });
          // 工具读到的图片必须放进 user 消息：OpenAI 兼容协议只在 user 消息里
          // 识别 image_url，tool 消息带图片会被丢弃，模型永远看不到。
          if (result.images?.length) {
            deferredImages.push({
              role: "user",
              content: IMAGE_TOOL_MESSAGE_PREFIX + `${call.name} 读取的图片`,
              images: result.images,
            });
          }
          yield { type: "tool_result", call, result };
        }
      }
      // 本批 tool 结果已经连续写完，再把图片与流式动作观察作为 user 消息补到后面
      this.messages.push(...deferredImages);
      if (streamedResults.length) {
        this.messages.push({
          role: "user",
          content: "流式动作结果：\n" + streamedResults.join("\n"),
        });
      }
      // 工具执行期间到达的后台事件现在插入才不会破坏 tool_calls/tool 配对
      this.flushDeferredContextMessages();
    }

    if (signal.aborted) {
      yield { type: "error", message: "aborted", code: "ABORTED", ...usagePayload() };
      return;
    }
    // 步数用尽时先让模型收尾，把已完成的内容和产物说清楚，避免用户只看到“无回复”。
    yield* this.budgetSummary(activeProvider, activeModel, "MAX_STEPS", signal, recordUsage);
    yield { type: "error", message: "max steps exceeded", code: "MAX_STEPS", ...usagePayload() };
    } finally {
      this.activeUsageRecorder = undefined;
    }
  }

  /**
   * 预算耗尽时的收尾调用：禁用工具再问一次，只让模型总结“做了什么、产物在哪、还差什么”。
   * 失败或空结果时退回固定文案；无论哪种都会把文本写回消息，供下一轮继续。
   */
  private async *budgetSummary(
    provider: Provider,
    model: string,
    code: "MAX_STEPS" | "TOOL_BUDGET" | "NO_PROGRESS",
    signal: AbortSignal,
    recordUsage: (usage: Usage) => void,
  ): AsyncIterable<RunEvent> {
    if (signal.aborted) return;
    const limitText =
      code === "NO_PROGRESS"
        ? "连续只读查看次数"
        : code === "MAX_STEPS"
          ? "步数"
          : "工具调用次数";
    const instruction =
      "系统提示（不是用户的新指令）：本轮已达到" +
      limitText +
      "上限，必须马上收尾。请用 2–5 句话说明：已经完成了什么、产出的文件或结论在哪里、还差什么。" +
      "不要再调用工具，不要编造未完成的结果。使用用户使用的语言。";
    let text = "";
    const summaryEffort: ReasoningEffort | undefined = this.activeReasoningEffort();
    try {
      const request = {
        model,
        messages: [
          ...this.requestMessages(),
          { role: "user" as const, content: instruction },
        ],
        tools: [],
        temperature: this.temperature,
        maxTokens: Math.min(this.maxTokens ?? 800, 800),
        ...(summaryEffort ? { reasoningEffort: summaryEffort } : {}),
        signal,
      };
      for await (const event of provider.complete(request)) {
        if (event.type === "usage") {
          recordUsage(event.usage);
          continue;
        }
        if (event.type === "text") {
          text += event.delta;
          yield event;
        }
      }
    } catch {
      // 收尾调用失败时用固定文案兜底，仍然保留本轮已完成的工作
    }
    const fallback =
      "本轮已达到" +
      limitText +
      "上限（" +
      code +
      "），没能生成完整结论。已执行的操作和产物仍保留在工作区；请缩小任务范围，或调高该 Bot 的单轮限制后继续。";
    const finalText = text.trim() ? text : fallback;
    if (!text.trim()) {
      yield { type: "text", delta: fallback };
    }
    this.messages.push({ role: "assistant", content: finalText });
  }

  private fillPending(calls: ToolCall[], code: string, message: string): void {
    for (const call of calls) {
      this.messages.push({
        role: "tool",
        toolCallId: call.id,
        content: `ERROR ${code}: ${message}`,
      });
    }
  }

  /** 放进 system prompt 的稳定上下文（摘要 / 结构化状态 / 长期事实） */
  private systemExtraText(): string {
    const sections: string[] = [];
    if (this.contextFacts) sections.push(this.contextFacts);
    if (this.contextState) sections.push("Current session state (structured):\n" + this.contextState);
    if (this.contextSummary) {
      sections.push(
        "Conversation summary so far (compacted from earlier turns):\n" + this.contextSummary,
      );
    }
    return sections.join("\n\n");
  }

  /** 摘要等易变内容只附到当前 user 消息，保持 system 前缀稳定以命中缓存 */
  private injectedUserText(): string {
    return [
      this.systemExtraText(),
      this.dynamicContext,
      this.toolContext,
      this.efficiencyHint,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  /**
   * 溢出恢复：按比例保留最近的整轮历史（始终保留 system 和当前轮），
   * 只在 user 边界切分，保证 tool_calls 与 tool 结果不被拆开。
   */
  private selectShrunkMessages(fraction: number): {
    messages: Message[];
    userIndex: number;
  } {
    const system = this.messages[0];
    const head = system?.role === "system" ? 1 : 0;
    const currentIndex = this.turnUserIndex;
    if (currentIndex < head || currentIndex >= this.messages.length) {
      return { messages: this.messages, userIndex: currentIndex };
    }
    const starts: number[] = [];
    for (let index = head; index < currentIndex; index += 1) {
      if (this.messages[index]?.role === "user") starts.push(index);
    }
    if (starts.length === 0) {
      const messages = system ? [system, ...this.messages.slice(currentIndex)] : this.messages.slice(currentIndex);
      return { messages, userIndex: system ? 1 : 0 };
    }
    const olderChars = this.messages
      .slice(head, currentIndex)
      .reduce((sum, message) => sum + messageSize(message), 0);
    const budget = Math.max(400, Math.floor(olderChars * Math.max(0, Math.min(1, fraction))));
    let keepStart = currentIndex;
    let used = 0;
    for (let index = starts.length - 1; index >= 0; index -= 1) {
      const start = starts[index]!;
      const end = keepStart;
      let turnChars = 0;
      for (let cursor = start; cursor < end; cursor += 1) {
        turnChars += messageSize(this.messages[cursor]!);
      }
      if (keepStart !== currentIndex && used + turnChars > budget) break;
      keepStart = start;
      used += turnChars;
      if (used >= budget) break;
    }
    const suffix = this.messages.slice(keepStart);
    const messages = system ? [system, ...suffix] : suffix;
    return { messages, userIndex: this.turnUserIndex - keepStart + (system ? 1 : 0) };
  }

  private requestMessages(rebuild = false, shrinkFraction?: number): Message[] {
    const system = this.messages[0]?.role === "system" ? this.messages[0] : undefined;
    const userText = this.injectedUserText();
    // 动态上下文只追加在请求末尾，不改写任何已持久化的历史消息：
    // 上一回合发送过的前缀在下一回合仍保持字节一致，才能复用供应商的前缀缓存。
    const appendInjected = (messages: Message[]): Message[] =>
      userText
        ? [...messages, { role: "user" as const, content: INJECTED_CONTEXT_PREFIX + userText }]
        : messages;
    if (rebuild) {
      // 400/溢出保底：只保留 system + 当前轮 user，丢弃历史里可能畸形/超长的消息。
      const index = this.turnUserIndex;
      const current = index >= 0 ? this.messages[index] : undefined;
      let messages: Message[] = system ? [system] : [];
      if (current?.role === "user") messages.push(current);
      else messages.push({ role: "user", content: "" });
      return appendInjected(
        normalizeToolMessageOrder(this.pruneHistoryImages(messages)),
      );
    }
    const fraction = shrinkFraction ?? this.shrinkFraction;
    let base: Message[];
    if (fraction !== undefined && fraction < 1) {
      base = this.selectShrunkMessages(fraction).messages;
    } else {
      base = this.messages;
    }
    const messages = [...base];
    // 历史可能来自旧版本落盘数据：发出前兜底修复 tool_calls/tool 错位，
    // 保证上游看到的每一条 tool_call 都紧跟对应结果。
    const imageLimit = this.dropAllImages ? 0 : this.maxRequestImages;
    return appendInjected(
      normalizeToolMessageOrder(this.pruneHistoryImages(messages, imageLimit)),
    );
  }

  /** 只给模型保留最近若干张图片；更早的图片消息降级为文字，避免每步重复发送 base64 图片 */
  private pruneHistoryImages(messages: Message[], maxImages = this.maxRequestImages): Message[] {
    let kept = 0;
    let pruned = false;
    const result = [...messages];
    for (let index = result.length - 1; index >= 0; index -= 1) {
      const message = result[index];
      if (!message?.images?.length) continue;
      if (kept < maxImages) {
        kept += 1;
        continue;
      }
      pruned = true;
      const { images: _images, ...rest } = message;
      result[index] = {
        ...rest,
        content: message.content.startsWith(IMAGE_TOOL_MESSAGE_PREFIX)
          ? "[较早的工具图片已省略；如需再看请重新截图或用 image_view 查看已保存的路径]"
          : message.content,
      };
    }
    return pruned ? result : messages;
  }

  /**
   * 折叠较早的工具回显：只保留最近 keepRecentToolResults 条原文，更早的大段输出
   * 保留首尾并加省略说明。除了单条上限外还有总量预算，消息再多也不会线性膨胀。
   *
   * 预算分配优先保住「上一轮 + 当前轮」的细节：用户常在原任务上改一点再跑，
   * 上一轮的命令与回显是最重要的可复用上下文；把它们早早就压成几十个字符，
   * 模型下一轮只能重新读文档、重新探索命令，表现为同样的事每次都要很多步。
   * 更早的历史仍按小预算折叠；不改 tool_calls 配对/消息顺序，不额外调用模型。
   */
  private pruneStaleToolResults(): void {
    const keep = this.keepRecentToolResults;
    if (keep <= 0) return;
    const indices: number[] = [];
    for (let index = 0; index < this.messages.length; index += 1) {
      if (this.messages[index]?.role === "tool") indices.push(index);
    }
    if (indices.length <= keep) return;
    const cutoff = indices[indices.length - keep] ?? this.messages.length;
    const recentToolCallIds = new Set<string>();
    for (const index of indices) {
      if (index < cutoff) continue;
      const id = this.messages[index]?.toolCallId;
      if (id) recentToolCallIds.add(id);
    }
    // 最近两轮（上一条用户消息起）之外算旧历史；没有历史用户消息时只保当前轮。
    const currentStart = this.turnUserIndex >= 0 ? this.turnUserIndex : 0;
    let previousTurnStart = -1;
    for (let index = currentStart - 1; index > 0; index -= 1) {
      if (this.messages[index]?.role === "user") {
        previousTurnStart = index;
        break;
      }
    }
    const protectedStart = previousTurnStart >= 0 ? previousTurnStart : currentStart;
    const staleToolIndices = indices.filter((index) => index < cutoff);
    const nearIndices = staleToolIndices.filter((index) => index > protectedStart);
    const farIndices = staleToolIndices.filter((index) => index <= protectedStart);

    const foldResults = (group: readonly number[], budget: number): number => {
      if (group.length === 0 || budget <= 0) return 0;
      const cap = fitStaleCap(
        group.map((index) => this.messages[index]?.content.length ?? 0),
        this.staleToolResultChars,
        budget,
        COMPACT_STALE_MARKER.length,
      );
      const headLen = Math.max(1, Math.floor(cap * 0.58));
      const tailLen = Math.max(0, cap - headLen);
      let used = 0;
      for (const index of group) {
        const message = this.messages[index];
        if (!message) continue;
        const content = message.content;
        if (content.length <= cap + COMPACT_STALE_MARKER.length - 1) {
          used += content.length;
          continue;
        }
        const folded =
          `${content.slice(0, headLen)}${COMPACT_STALE_MARKER}` +
          (tailLen > 0 ? content.slice(-tailLen) : "");
        used += folded.length;
        this.messages[index] = { ...message, content: folded };
      }
      return used;
    };

    const usedNear = foldResults(nearIndices, this.staleToolResultTotalChars);
    foldResults(farIndices, Math.max(1_000, this.staleToolResultTotalChars - usedNear));

    // 旧 assistant toolCalls.arguments 同样常驻历史，按相同保留窗口和预算折叠。
    const argCap = this.staleToolArgChars;
    if (argCap <= 0) return;
    const oldCalls: Array<{ messageIndex: number; call: ToolCall }> = [];
    for (let index = 0; index < cutoff; index += 1) {
      const message = this.messages[index];
      if (!message?.toolCalls?.length) continue;
      for (const call of message.toolCalls) {
        if (!recentToolCallIds.has(call.id)) oldCalls.push({ messageIndex: index, call });
      }
    }
    if (oldCalls.length === 0) return;
    const nearCalls = oldCalls.filter((item) => item.messageIndex > protectedStart);
    const farCalls = oldCalls.filter((item) => item.messageIndex <= protectedStart);

    const foldArgs = (
      items: ReadonlyArray<{ messageIndex: number; call: ToolCall }>,
      budget: number,
    ): number => {
      if (items.length === 0 || budget <= 0) return 0;
      const cap = fitStaleCap(
        items.map((item) => item.call.arguments.length),
        argCap,
        budget,
        COMPACT_ARG_MARKER.length,
      );
      const headLen = Math.max(1, Math.floor(cap * 0.65));
      const tailLen = Math.max(0, cap - headLen);
      const replacements = new Map<string, string>();
      const touched = new Set<number>();
      let used = 0;
      for (const item of items) {
        const args = item.call.arguments;
        if (args.length <= cap + COMPACT_ARG_MARKER.length - 1) {
          used += args.length;
          continue;
        }
        const folded =
          args.slice(0, headLen) +
          COMPACT_ARG_MARKER +
          (tailLen > 0 ? args.slice(-tailLen) : "");
        replacements.set(item.call.id, folded);
        touched.add(item.messageIndex);
        used += folded.length;
      }
      if (replacements.size === 0) return used;
      for (const messageIndex of touched) {
        const message = this.messages[messageIndex];
        if (!message?.toolCalls) continue;
        this.messages[messageIndex] = {
          ...message,
          toolCalls: message.toolCalls.map((call) => {
            const next = replacements.get(call.id);
            return next === undefined ? call : { ...call, arguments: next };
          }),
        };
      }
      return used;
    };

    const usedNearArgs = foldArgs(nearCalls, this.staleToolArgTotalChars);
    foldArgs(farCalls, Math.max(1_000, this.staleToolArgTotalChars - usedNearArgs));
  }

  private trimHistory(): void {
    if (this.messages.length <= 1) return;
    let total = this.messages.reduce((sum, message) => sum + messageSize(message), 0);
    while (total > this.maxContextChars) {
      const firstUser = this.messages.findIndex(
        (message, index) => index > 0 && message.role === "user",
      );
      if (firstUser < 0) return;

      let nextUser = -1;
      for (let index = firstUser + 1; index < this.messages.length; index += 1) {
        if (this.messages[index].role === "user") {
          nextUser = index;
          break;
        }
      }
      if (nextUser < 0) return;

      const removed = this.messages.splice(firstUser, nextUser - firstUser);
      total -= removed.reduce((sum, message) => sum + messageSize(message), 0);
    }
  }

  /**
   * 供 parallel 等元工具调用：按工具名执行一次子调用，复用同样的审批、日志与结果裁剪。
   * 子调用在父调用的上下文中执行（共享 turnId/runId/workspace/signal）。
   */
  async runNestedTool(name: string, input: unknown, parent: ToolContext): Promise<ToolResult> {
    this.nestedCallSeq += 1;
    const call: ToolCall = {
      id: `${parent.callId}:sub${this.nestedCallSeq}`,
      name,
      arguments: JSON.stringify(input ?? {}),
    };
    return await this.executeTool(call, {
      turnId: parent.turnId,
      runId: parent.runId,
      signal: parent.signal,
    });
  }

  /**
   * 整批调用是否都能安全并发：未知工具、写操作、需要逐条审批的破坏性工具
   * 一律退回串行（现有顺序与审批行为保持不变）。
   */
  private canRunParallelBatch(calls: readonly ToolCall[]): boolean {
    for (const call of calls) {
      const tool = this.tools.get(call.name);
      if (!tool) return false;
      if (this.approveTool && tool.risk === "destructive") return false;
      let safe: boolean;
      if (tool.parallelSafeForInput) {
        let input: unknown;
        try {
          input = call.arguments ? JSON.parse(call.arguments) : {};
        } catch {
          return false;
        }
        safe = tool.parallelSafeForInput(input);
      } else {
        safe = tool.parallelSafe ?? (tool.risk === "read" && tool.idempotent);
      }
      if (!safe) return false;
    }
    return true;
  }

  private async executeTool(
    call: ToolCall,
    ids: { turnId: string; runId: string; signal: AbortSignal },
    fromModel = false,
  ): Promise<ToolResult> {
    const tool = this.tools.get(call.name);
    if (!tool) {
      return {
        ok: false,
        content: `Unknown tool: ${call.name}`,
        error: { code: "NOT_FOUND", message: "unknown tool", retryable: false },
      };
    }
    // hidden 工具不出现在给模型的 schema 里，模型也不该按名字直接调用。
    // 典型场景：主 Bot 的 computer_* 已收进 computer_task 子代理，若模型凭历史惯性
    // 喊出 computer_batch 等名字，必须挡回并引导它改用 computer_task，否则子代理被绕过。
    // 本地行命令 / 流式动作 / 工具嵌套调用走别的入口（fromModel=false），不受影响。
    if (fromModel && tool.hidden === true) {
      const delegate = call.name.startsWith("computer_")
        ? "请改用 computer_task 把桌面任务委派给电脑操作子代理。"
        : "该工具不供直接调用。";
      return {
        ok: false,
        content: `工具 ${call.name} 不能直接调用。${delegate}`,
        error: { code: "HIDDEN_TOOL", message: "tool is hidden from the model", retryable: false },
      };
    }

    let input: unknown;
    try {
      input = call.arguments.trim() ? JSON.parse(call.arguments) : {};
    } catch {
      return {
        ok: false,
        content: "Invalid JSON arguments",
        error: { code: "INVALID_ARGS", message: "invalid JSON arguments", retryable: false },
      };
    }

    const context: ToolContext = {
      turnId: ids.turnId,
      runId: ids.runId,
      workspace: this.workspace,
      signal: ids.signal,
      log: (event) => this.logger?.(event),
      budget: { maxSteps: this.maxSteps, maxToolCalls: this.maxToolCalls },
      callId: call.id,
    };

    if (tool.risk === "destructive" && this.approveTool) {
      const approved = await this.approveTool({ tool, input, ctx: context });
      if (!approved) {
        return {
          ok: false,
          content: "Tool call denied by user: " + call.name,
          error: { code: "TOOL_DENIED", message: "tool call denied by user", retryable: false },
        };
      }
    }

    const started = Date.now();
    this.logger?.({ event: "tool.call", name: call.name, callId: call.id });
    try {
      const result = await tool.run(input, context);
      const clipped = await truncateToolOutput(result.content, {
        workspace: this.workspace,
        callId: call.id,
        maxBytes: MAX_CONTEXT_BYTES,
        maxLines: TOOL_OUTPUT_MAX_LINES,
      });
      const finalResult: ToolResult = {
        ...result,
        content: clipped.text,
        truncated: result.truncated === true || clipped.truncated,
        ...(clipped.outputPath
          ? { meta: { ...(result.meta ?? {}), outputPath: clipped.outputPath } }
          : {}),
      };
      this.logger?.({
        event: "tool.result",
        name: call.name,
        callId: call.id,
        ok: finalResult.ok,
        durationMs: Date.now() - started,
        bytes: Buffer.byteLength(finalResult.content),
      });
      return finalResult;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger?.({
        event: "tool.error",
        name: call.name,
        callId: call.id,
        durationMs: Date.now() - started,
        error: message,
      });
      return {
        ok: false,
        content: message,
        error: { code: "INTERNAL", message: "tool failed", retryable: false },
      };
    }
  }
}

/**
 * 兜底修复消息序列：assistant.tool_calls 后面必须紧跟每个 call_id 的 tool 消息。
 * 历史里若被后台事件插入了 user/assistant 消息，把它们移到本批结果之后；
 * 真正丢失的结果用一条明确的 tool 消息补齐，避免上游整轮 400。
 */
function normalizeToolMessageOrder(messages: readonly Message[]): Message[] {
  const output: Message[] = [];
  let index = 0;
  while (index < messages.length) {
    const message = messages[index]!;
    if (message.role !== "assistant" || !message.toolCalls?.length) {
      output.push(message);
      index += 1;
      continue;
    }
    output.push(message);
    index += 1;
    const expected = new Set(message.toolCalls.map((call) => call.id));
    const results: Message[] = [];
    const moved: Message[] = [];
    while (index < messages.length && expected.size > 0) {
      const next = messages[index]!;
      if (next.role === "tool" && next.toolCallId && expected.has(next.toolCallId)) {
        results.push(next);
        expected.delete(next.toolCallId);
      } else if (next.role !== "tool") {
        moved.push(next);
      } else {
        results.push(next);
      }
      index += 1;
    }
    output.push(...results);
    for (const id of expected) {
      output.push({
        role: "tool",
        toolCallId: id,
        content: "ERROR TOOL_RESULT_MISSING: 该工具调用的结果未回填，本条为宿主补齐的占位结果。",
      });
    }
    output.push(...moved);
  }
  return output;
}

function formatToolMessage(result: ToolResult): string {
  if (result.ok) return result.content || "(no output)";
  const code = result.error?.code ?? "TOOL_ERROR";
  const message = result.error?.message ?? "tool failed";
  return `ERROR ${code}: ${message}\n${result.content}`.trim();
}

/**
 * 在“单条上限 + 总字符预算”下拟合旧回显/参数的单条保留上限：
 * 未超过上限的短内容按原样计入，超长内容按 cap + marker 估算，逐步收窄直到总量不超预算。
 */
function fitStaleCap(
  lengths: readonly number[],
  maxCap: number,
  budget: number,
  markerLen: number,
): number {
  let cap = maxCap;
  for (let round = 0; round < 8; round += 1) {
    let total = 0;
    for (const length of lengths) {
      total += length <= cap + markerLen ? length : cap + markerLen;
    }
    if (total <= budget) break;
    cap = Math.max(32, Math.floor((cap * budget) / total));
    if (cap <= 32) break;
  }
  return Math.max(32, Math.min(maxCap, cap));
}

function messageSize(message: Message): number {
  const calls = message.toolCalls?.reduce(
    (sum, call) => sum + call.name.length + call.arguments.length,
    0,
  ) ?? 0;
  return message.content.length + calls;
}
