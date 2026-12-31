import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { AgentRuntime, ToolRegistry } from "@hl/agent-core";
import type { Provider, UsageCall } from "@hl/ai";
import type { AppConfig } from "../config/index.ts";
import { parseComputerActionLine, parseLocalComputerCommand } from "../computer/tools.ts";
import { DELEGATE_TASK_TOOL_NAME } from "@hl/contracts";
import { compactWorkerContextMessages } from "../subagent/context.ts";
import {
  buildDelegateSystemPrompt,
  createDelegateTaskTool,
  type DelegateBackgroundEnd,
  type DelegateBackgroundRecord,
  type DelegateBackgroundResult,
  type DelegateHelperAsset,
  type DelegateProgressUpdate,
  type DelegateTaskModel,
  type DelegateWorkerParams,
} from "../subagent/index.ts";
import {
  createBashTool,
  createJobTools,
  createBrowserTool,
  createEditTool,
  createHttpTool,
  createImageGenerateTool,
  createImageViewTool,
  createPlanTool,
  createReadTool,
  createParallelTool,
  createRunScriptTool,
  createVideoTools,
  createWebSearchTool,
  createWorkspaceSearchTool,
  createWriteTool,
  wslDistro,
  type JobFinishedInfo,
  type VaultResolver,
  type VideoToolsOptions,
  type WorkspaceEnvironment,
} from "../tools/index.ts";

function normalizeScopePath(raw: string, workspace: string): string | null {
  let value = raw.trim().replace(/\\/g, "/");
  if (!value) return null;
  const ws = workspace.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const lower = value.toLowerCase();
  if (ws && (lower === ws || lower.startsWith(ws + "/"))) {
    value = value.slice(ws.length).replace(/^\/+/, "");
  } else if (/^[a-z]:\//i.test(value) || value.startsWith("/")) {
    return null;
  }
  value = value.replace(/^\.\//, "").replace(/^\/+/, "");
  const parts: string[] = [];
  for (const part of value.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") return null;
    parts.push(part.toLowerCase());
  }
  return parts.join("/");
}

function pathAllowedInScopes(rawPath: unknown, scopes: readonly string[], workspace: string): boolean {
  if (typeof rawPath !== "string" || !rawPath.trim()) return false;
  const normalized = normalizeScopePath(rawPath, workspace);
  if (!normalized) return false;
  return scopes.some((scope) => normalized === scope || normalized.startsWith(scope + "/"));
}

function bashWriteTargets(command: string): string[] {
  const targets: string[] = [];
  const patterns = [
    /(?:^|[\s;|&(])(?:>>?|tee(?:\s+-a)?\s+)\s*(['"]?)([^\s'"|;&)]+)\1/g,
    /(?:^|[\s;|&(])(?:touch|mkdir(?:\s+-p)?|rm(?:\s+-[rf]+)?|cp(?:\s+-[rf]+)?|mv)\s+(?:-[^\s]+\s+)*['"]?([^\s'"|;&)]+)/g,
    /(?:^|[\s;|&(])(?:sed\s+-i\S*\s+|curl\s+[^|;&]*?-o\s+|wget\s+[^|;&]*?-O\s+|dd\s+[^|;&]*?of=)['"]?([^\s'"|;&)]+)/g,
  ];
  for (const pattern of patterns) {
    for (const match of command.matchAll(pattern)) {
      const value = match[2] ?? match[1] ?? "";
      if (
        value &&
        value !== "/dev/null" &&
        !value.startsWith("&") &&
        !value.startsWith("$") &&
        value !== "-"
      ) {
        targets.push(value);
      }
    }
  }
  return targets;
}

function workerScopeViolation(
  toolName: string,
  input: unknown,
  scopes: readonly string[],
  workspace: string,
): string | undefined {
  if (scopes.length === 0) return undefined;
  const record =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  if (toolName === "write" || toolName === "edit") {
    return pathAllowedInScopes(record.path, scopes, workspace)
      ? undefined
      : `工具 ${toolName} 的目标 ${String(record.path ?? "")} 不在允许的写入范围（${scopes.join("、")}）内`;
  }
  if (toolName === "bash" && typeof record.command === "string") {
    for (const target of bashWriteTargets(record.command)) {
      if (target.includes("://")) continue;
      if (!pathAllowedInScopes(target, scopes, workspace)) {
        return `bash 命令试图写入 ${target}，不在允许的写入范围（${scopes.join("、")}）内`;
      }
    }
    // 内联解释器脚本（python -c / node -e / heredoc）动态写文件：尽可能检查其中的路径字面量，
    // 无法确认目标时宁可拒绝，避免绕过 writeScopes 写坏并行任务的文件。
    const inlineInterpreter = /\b(?:python3?|node|deno|bun|ruby|perl|php)\b/i.test(record.command);
    const writeSignal =
      /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream|write_text|write_bytes|shutil\.(?:copy\w*|move)|os\.(?:remove|unlink|rename|replace)|fs\.(?:unlink|rm|rename|mkdir)|file_put_contents|File\.write)\b|open\s*\([^)]*['"][wax][b+]?['"]/i.test(
        record.command,
      );
    if (inlineInterpreter && writeSignal) {
      const quoted = [...record.command.matchAll(/(['"`])([^'"`\n]{1,240})\1/g)]
        .map((match) => match[2] ?? "")
        .filter(
          (value) =>
            value &&
            !/^https?:\/\//i.test(value) &&
            !/^[a-z]+$/i.test(value) &&
            (/[\\/]/.test(value) || /\.[a-z0-9]{1,8}$/i.test(value)),
        );
      if (quoted.length === 0) {
        return `bash 内联解释器脚本包含写文件操作，但无法确认目标在允许的写入范围（${scopes.join("、")}）内`;
      }
      for (const target of quoted) {
        if (!pathAllowedInScopes(target, scopes, workspace)) {
          return `bash 内联解释器脚本可能写入 ${target}，不在允许的写入范围（${scopes.join("、")}）内`;
        }
      }
    }
    return undefined;
  }
  if (toolName === "run_script" && typeof record.cwd === "string" && record.cwd.trim()) {
    return pathAllowedInScopes(record.cwd, scopes, workspace)
      ? undefined
      : `run_script 的 cwd ${record.cwd} 不在允许的写入范围（${scopes.join("、")}）内`;
  }
  return undefined;
}

/** 延迟加载的工具组：工具默认不进 schema，按需 tool_load(组名) 或按关键词自动加载 */
export interface DeferredToolGroup {
  id: string;
  /** 一句话说明（进入 system prompt 的组菜单） */
  description: string;
  /** 组内工具名（这些工具已正常注册，只是默认不暴露 schema） */
  tools?: string[];
  /** 用户输入命中任一关键词时自动加载该组 */
  keywords?: string[];
  /** 加载后附带到上下文里的提示词（例如 OpenUI 规范、复杂工具组用法） */
  prompt?: string;
}

export interface HarnessOptions {
  /** 宿主已缓存的稳定 system prompt；省略时由 buildSystemPrompt 重建 */
  systemPromptOverride?: string;
  /** Bot 专属工作区指令（AGENTS.md） */
  workspaceInstructions?: { path: string; content: string };
  /** 模型家族 prompt profile（default/deepseek/claude/openai/gemini/qwen-kimi） */
  modelProfile?: string;
  /** 延迟加载的工具组；默认开启按关键词自动预加载 */
  deferredToolGroups?: DeferredToolGroup[];
  /** 是否按用户输入关键词自动预加载延迟工具组（默认 true） */
  autoLoadDeferredTools?: boolean;
  /** 溢出时由宿主执行的持久化压缩（摘要 + 保留 tail） */
  compactInTurn?: (
    messages: readonly import("@hl/ai").Message[],
  ) => Promise<{ summary: string; tail: import("@hl/ai").Message[] } | null>;
  /** 工具入口归档：截断前保存完整输出；返回引用写入 meta.fullOutputRef */
  archiveToolOutput?: import("@hl/agent-core").RuntimeOptions["archiveToolOutput"];
  /** 解析只读上下文引用（obj:<hash> / ctx:<eventId>），供 read 工具按引用读回归档 */
  resolveReadRef?: (ref: string) => Promise<string | null>;
  /** 每步请求前刷新上下文投影（同步新消息到事件日志并应用 fold，同回合立即生效） */
  refreshContext?: import("@hl/agent-core").RuntimeOptions["refreshContext"];
  /** 工具入口卸载策略（归档后、消息进入模型前判断是否替换为预览） */
  planToolOutput?: import("@hl/agent-core").RuntimeOptions["planToolOutput"];
  config: AppConfig;
  provider: Provider;
  /** 主模型条目的账单名（单价/用量按该名字查）；缺省用 config.model */
  modelName?: string;
  /** 主模型失败时的备用 Provider / 模型名 */
  fallbackProvider?: Provider;
  fallbackModel?: string;
  /** 备用模型的账单名；缺省用 fallbackModel */
  fallbackModelName?: string;
  /** 每次模型调用产生用量时回调（用于子代理把用量并入主轮） */
  onUsage?: (call: UsageCall) => void;
  /** 同一模型的备用鉴权 Provider；主 key 401 时切换 */
  authFallbackProvider?: Provider;
  allowBash: boolean;
  /** workspace 运行环境；wsl 时 bash 在 WSL Linux 中执行；remote 时走 SSH/SFTP */
  workspaceEnv?: WorkspaceEnvironment;
  /** WSL 发行版名；缺省读取 HL_WSL_DISTRO 或 Ubuntu */
  wslDistro?: string;
  /** 文件工具使用的文件系统；缺省本地。remote 环境由宿主注入 SFTP fs */
  workspaceFs?: import("../remote/index.ts").WorkspaceFs;
  /** remote 环境的连接解析；bash 工具据此经 SSH 执行命令 */
  resolveRemote?: () => Promise<import("../remote/index.ts").ResolvedRemoteConnection | undefined>;
  /** 节点执行器模式：bash 命令经此回调路由到节点 Bot 子进程（优先于 SSH） */
  execRemote?: (
    command: string,
    options: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<import("../remote/index.ts").ExecResult>;
  /** 后台命令任务完成通知（宿主用来唤醒对话汇报结果） */
  onJobFinished?: (info: JobFinishedInfo) => void | Promise<void>;
  /** destructive 工具执行前的宿主审批 */
  approveTool?: (request: {
    tool: import("@hl/agent-core").Tool;
    input: unknown;
    ctx: import("@hl/agent-core").ToolContext;
  }) => Promise<boolean>;
  /** 动作门禁：返回 ToolResult 则拦截本次调用（如生成待确认动作），返回 null 放行。 */
  toolGate?: (request: {
    tool: import("@hl/agent-core").Tool;
    input: unknown;
    ctx: import("@hl/agent-core").ToolContext;
  }) => Promise<import("@hl/agent-core").ToolResult | null>;
  logger?: (event: Record<string, unknown>) => void;
  /** 当前 Bot id（子代理 helper 资产归属等） */
  botId?: string;
  /** Bot 人格（SOUL.md 内容）；注入 system prompt */
  persona?: string;
  /** Bot 核心记忆（MEMORY.md 内容）+ 文件路径；Bot 通过文件工具自行维护 */
  memory?: { content: string; path: string };
  /** Bot 专属知识库索引摘要；与 memory 独立，只注入概览不注入全文 */
  knowledgeSummary?: string;
  /** 结构化会话状态投影（当前事务/约定/下一步）；每次请求随 system prompt 注入 */
  sessionState?: string;
  /** 生效的长期按键事实投影；每次请求随 system prompt 注入 */
  facts?: string;
  /** 是否注册了 history_search；启用时注入检索与拒答规则 */
  historySearch?: boolean;
  /** 是否注册了 vault_list / vault_propose；启用时注入保管库规则 */
  vaultTools?: boolean;
  /** 电脑操作模式与停止热键；启用时注入 computer_task 委派说明 */
  computerUse?: {
    mode: import("@hl/contracts").ComputerUseMode;
    stopHotkey: string;
    /** 操作目标：默认本机；remote-linux 表示通过 SSH 连接的远端 Linux 桌面 */
    target?: "local" | "remote-linux";
    /**
     * 主模型流式动作（旧模式）：模型逐行输出命令，行结束即执行。
     * 委派 computer_task 子代理后主 runtime 不再启用，仅在兼容旧调用时保留。
     */
    streamActions?: boolean;
    /** 用户直接在对话里输入桌面行命令时本地直接执行（不调用模型） */
    localCommands?: boolean;
    /** 视觉输入方式：优先连续视频流，模型不支持时回退离散截图 */
    visualMode?: "video-stream" | "frames" | "text-only";
    /** 用户接管检测；返回 true 时丢弃在途动作并结束本轮 */
    userInterrupt?: () => boolean | Promise<boolean>;
  };
  /** Bot 职责说明；注入 system prompt */
  rolePrompt?: string;
  /** 回复呈现规则（OpenUI 等）；由宿主按界面能力注入 */
  uiPrompt?: string;
  /** bash/http 的 vault:// 引用解析；由宿主按 Bot/任务权限决定是否放行 */
  vaultResolver?: VaultResolver;
  /** 测试/内网部署时允许 http_request 访问回环与私有地址 */
  allowHttpPrivate?: boolean;
  /** SearXNG 兼容搜索端点；省略时依次用 Bing HTML 与 DuckDuckGo HTML */
  webSearchBaseUrl?: string;
  /** 允许 SearXNG 端点使用内网地址 */
  webSearchAllowPrivate?: boolean;
  /** 图像生成的模型接口配置；省略时不注册该工具 */
  imageGenerate?: { apiKey: string; baseUrl: string; model: string };
  /** 视频工具配置（FFmpeg 路径、模型原生视频能力、语音转写回调等） */
  video?: Omit<VideoToolsOptions, "extraRoots" | "fs" | "logger">;
  /** 宿主层注入的额外工具（如 web 的管理工具） */
  extraTools?: import("@hl/agent-core").Tool[];
  /** 工具注册过滤器：返回 false 的工具不注册（用于主从分工时收窄主模型工具集 / 子代理权限） */
  toolFilter?: (tool: import("@hl/agent-core").Tool) => boolean;
  /**
   * 思考/执行分工：提供后注册 delegate_task 工具，把具体执行交给独立子代理。
   * 未提供时行为与单模型完全一致。
   */
  delegate?: {
    execution: DelegateTaskModel;
    strong: DelegateTaskModel;
    /** 子代理模型调用的用量回调（宿主用来把子代理用量并入当前回合账本） */
    onUsage?: (call: UsageCall) => void;
    /** 后台子代理启动/结束回调（宿主持久化状态，用于重启后补偿提示） */
    onBackgroundStart?: (record: DelegateBackgroundRecord) => void;
    onBackgroundEnd?: (end: DelegateBackgroundEnd) => void;
    /** 后台子代理完成回调（宿主用来唤醒对话并注入结果） */
    onBackgroundResult?: (result: DelegateBackgroundResult) => void | Promise<void>;
    /** 后台子代理用量回调（主回合可能已结束，需要宿主直接记账） */
    onBackgroundUsage?: (call: UsageCall) => void;
    /** 默认 true：后台子任务结果保留在本回合内等待并继续处理，不允许主回合提前结束 */
    awaitInTurn?: boolean;
    /** 子代理实时步骤进度：宿主据此更新当前工具卡片并推送 SSE */
    onProgress?: (update: DelegateProgressUpdate) => void;
    /** 子代理成功写出脚本文件时的回调（宿主沉淀可复用 helper 资产） */
    onHelperAsset?: (asset: DelegateHelperAsset) => void;
    maxSteps?: number;
    maxToolCalls?: number;
    maxContextChars?: number;
    maxDurationMs?: number;
  };
  /** 仅注册这些工具名；undefined 表示全部 */
  enabledTools?: string[];
  /** 群聊等受限场景额外禁用的工具（注册入口直接拦截，含技能/连接器/额外工具） */
  disabledTools?: string[];
  /** 可用技能菜单（名称 + 触发条件）；注入 system prompt，正文由 skill_load 按需读取 */
  skillMenu?: string;
  /** 技能注册表；提供后启用运行时预检：命令命中技能触发词时必须先 skill_load */
  skillRegistry?: import("../skills/index.ts").SkillRegistry;
  /** 当前 Bot 启用的技能集（与 skillRegistry 一起用于预检）；null/undefined 表示全部 */
  enabledSkills?: string[] | null;
  /** 是否注册了 skill_author；启用时注入自建技能规则 */
  skillAuthoring?: boolean;
  /** 技能工具；可见性由每 Bot 的 enabledSkills 决定，不受 enabledTools 过滤 */
  skillTools?: import("@hl/agent-core").Tool[];
  /** 连接器工具；可见性由每 Bot 的 enabledConnectors 决定，不受 enabledTools 过滤 */
  connectorTools?: import("@hl/agent-core").Tool[];
  /** 连接器的中文触发提示；注入 system prompt 引导模型调用工具 */
  connectorHint?: string;
}

const MAX_PERSONA_CHARS = 8_000;
const MAX_MEMORY_CHARS = 4_000;

export interface Harness {
  runtime: AgentRuntime;
  registry: ToolRegistry;
  systemPrompt: string;
  /** 单独取消该 Bot 当前运行中的后台子任务（宿主 UI/API 使用） */
  cancelDelegateWorker?: (workerId: string) => boolean;
}

export function createHarness(options: HarnessOptions): Harness {
  const registry = new ToolRegistry();
  const enabled = options.enabledTools ? new Set(options.enabledTools) : null;
  const disabled = options.disabledTools ? new Set(options.disabledTools) : null;
  const toolFilter = options.toolFilter;
  const deferredGroups = options.deferredToolGroups ?? [];
  const deferredToolGroup = new Map<string, DeferredToolGroup>();
  for (const group of deferredGroups) {
    for (const name of group.tools ?? []) deferredToolGroup.set(name, group);
  }
  const loadedToolGroups = new Set<string>();
  const toolGroupGate = (tool: import("@hl/agent-core").Tool): import("@hl/agent-core").Tool => {
    const group = deferredToolGroup.get(tool.name);
    if (!group) return tool;
    return {
      ...tool,
      async run(input, ctx) {
        if (!loadedToolGroups.has(group.id)) {
          return {
            ok: false,
            content:
              `TOOL_NOT_LOADED: 工具 ${tool.name} 属于延迟加载组「${group.id}」（${group.description}）。` +
              `请先调用 tool_load(name="${group.id}") 加载该组，再重试同一调用。`,
            error: {
              code: "TOOL_NOT_LOADED",
              message: "tool group is not loaded",
              retryable: false,
            },
          };
        }
        return await tool.run(input, ctx);
      },
    };
  };
  const register = (tool: import("@hl/agent-core").Tool): void => {
    if (disabled?.has(tool.name)) return;
    if (toolFilter && !toolFilter(tool)) return;
    if (!enabled || enabled.has(tool.name)) {
      // 同名工具（内置/MCP/插件间冲突）不能让整个 runtime 构建失败。
      // 保留先注册者并记日志，避免一个畸形插件 DoS 所有 Bot。
      if (registry.get(tool.name)) {
        options.logger?.({ event: "tool.duplicate_skipped", name: tool.name });
        return;
      }
      const gated = options.toolGate
        ? {
            ...tool,
            async run(input: unknown, ctx: import("@hl/agent-core").ToolContext) {
              const blocked = await options.toolGate!({ tool, input, ctx });
              if (blocked) return blocked;
              return await tool.run(input, ctx);
            },
          }
        : tool;
      registry.register(toolGroupGate(gated));
    }
  };
  // Bot 记忆目录显式授权为文件工具的额外可写根
  const extraRoots = options.memory
    ? [options.memory.path.slice(0, options.memory.path.lastIndexOf("/"))]
    : [];
  const fs = options.workspaceFs;
  // ── 技能预检门禁：命令命中已启用技能触发词时，本轮必须先 skill_load 读取正文 ──
  // 仅靠 system prompt 时弱模型经常跳过技能直接裸敲命令；在 bash 入口做确定性兜底。
  const gateRegistry = options.skillRegistry;
  const gateSkillTools = (options.skillTools ?? []).some((tool) => tool.name === "skill_load");
  const gateEnabled = Boolean(gateRegistry && gateSkillTools);
  let gateTurnId = "";
  const loadedSkills = new Set<string>();
  /** 本轮已注入过的门禁强化提示，避免同一拒绝信息反复追加 */
  const emittedGuardHints = new Set<string>();
  /** 本轮已加载技能自带的可执行资产：允许命令里用 `# skill-asset: <skill>/<name>` 显式放行 */
  const loadedSkillAssets = new Map<string, Set<string>>();
  const recordLoadedSkillAssets = (
    skillName: string,
    assets: ReadonlyArray<{ name?: unknown }> | undefined,
  ): void => {
    if (!assets || assets.length === 0) return;
    const names = new Set<string>();
    for (const asset of assets) {
      if (typeof asset.name === "string" && asset.name.trim()) names.add(asset.name.trim());
    }
    if (names.size > 0) loadedSkillAssets.set(skillName, names);
  };
  const syncGateTurn = (turnId: string): void => {
    if (turnId !== gateTurnId) {
      gateTurnId = turnId;
      loadedSkills.clear();
      loadedSkillAssets.clear();
      emittedGuardHints.clear();
    }
  };
  const CUSTOM_BYPASS_RE = /(^|\n)\s*#\s*custom\s*:/i;
  const SKILL_ASSET_MARKER_RE = /#\s*skill-asset:\s*([a-z0-9][a-z0-9._-]*)\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})/;
  const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const commandPositionRe = (name: string): RegExp =>
    new RegExp(`(^|[\\n;&|(])\\s*${escapeRegExp(name)}(?=$|[\\s;&|)])`, "i");
  const matchesAvoid = (command: string, pattern: string): boolean => {
    const p = pattern.trim();
    if (!p) return false;
    if (!command.toLowerCase().includes(p.toLowerCase())) return false;
    // 短命令名/别名只在“命令位置”（行首、换行、; && | ( 之后）才算真正调用，
    // 避免把 mdrun log --cmd 'adr ...' 里的描述文本误判成执行 adr。
    return /^[a-z0-9_.-]+$/i.test(p) ? commandPositionRe(p).test(command) : true;
  };
  const usesCommand = (command: string, name: string): boolean =>
    new RegExp(`(^|[^a-z0-9_.-])${escapeRegExp(name)}(?=$|[^a-z0-9_.-])`, "i").test(command);
  // 临时解释器脚本：python/node heredoc、-c/-e 内联执行，或先 cat>xxx.py 再跑
  const INLINE_SCRIPT_RE =
    /(^|[\n;&|]\s*)(?:[^\s]*\/)?(?:python3?|node|deno|ruby|perl|php)\b[^\n]*(?:<<|-c\s|-e\s|-c$|-e$)/im;
  const WRITE_SCRIPT_RE =
    /(^|[\n;&|]\s*)(?:cat|tee)\b[^\n]*>>?\s*[^\n]*\.(?:py|js|mjs|cjs|ts|rb|pl|php)\b/im;
  const usesInlineScript = (command: string): boolean =>
    INLINE_SCRIPT_RE.test(command) || WRITE_SCRIPT_RE.test(command);
  /**
   * 判断一条临时脚本是否真的在操作某个已加载技能的领域：
   * 只有脚本内出现该技能声明的命令/避免写法/名称/单 token 触发词，或命中 matchCommand 时才拦。
   * 这样「技能已加载后，用 python 解析结果文件/读 JSONL」不会被误判成绕过技能。
   */
  const skillTouchesCommand = (
    command: string,
    skill: { name: string; commands?: string[]; avoid?: string[] },
  ): boolean => {
    // 只按技能显式 commands / avoid / 技能名判断内联脚本是否真的调用该领域能力；
    // 不用触发词子串匹配命令全文，避免“python 只是编辑本地脚本/解析结果里出现的命令名”被误拦。
    const lower = command.toLowerCase();
    for (const pattern of skill.avoid ?? []) {
      const needle = pattern.trim().toLowerCase();
      if (needle.length >= 2 && lower.includes(needle)) return true;
    }
    const tokens = new Set<string>();
    const addToken = (value: string): void => {
      const token = value.trim();
      if (!/^[A-Za-z][A-Za-z0-9_.-]{1,63}$/.test(token)) return;
      const normalized = token.toLowerCase();
      if (normalized.length < 2) return;
      tokens.add(normalized);
    };
    for (const name of skill.commands ?? []) addToken(name.trim().split(/\s+/)[0] ?? "");
    addToken(skill.name);
    for (const token of tokens) {
      if (usesCommand(command, token)) return true;
    }
    return false;
  };
  const withSkillPreflight = (tool: import("@hl/agent-core").Tool): import("@hl/agent-core").Tool => {
    if (!gateEnabled || !gateRegistry) return tool;
    return {
      ...tool,
      async run(input, ctx) {
        syncGateTurn(ctx.turnId);
        const command =
          input && typeof input === "object" && typeof (input as { command?: unknown }).command === "string"
            ? (input as { command: string }).command
            : "";
        if (!command) return await tool.run(input, ctx);
        // 技能资产自带的脚本/模板：命令显式标注 `# skill-asset: <skill>/<name>` 且该技能本轮已加载时放行
        const assetMarker = SKILL_ASSET_MARKER_RE.exec(command);
        const assetBypass = Boolean(
          assetMarker &&
            loadedSkillAssets.get(assetMarker[1] ?? "")?.has(assetMarker[2] ?? ""),
        );
        const bypass = CUSTOM_BYPASS_RE.test(command) || assetBypass;
        const matches = gateRegistry.matchCommand(command, options.enabledSkills ?? null);
        let autoLoaded: { name: string; attachment: string } | undefined;
        const autoLoadedAttachment = (): string => autoLoaded?.attachment ?? "";
        // 命中已启用技能但本轮未加载：自动加载正文并继续执行当前命令，
        // 不再把第一次调用判成失败让模型重试；若命令本身用了 avoid 写法，下面仍会被拦回并给出改法。
        // 正文随本条工具结果一起返回（进入消息历史），不写进长期 toolContext，避免每轮重复堆积。
        if (!bypass && matches.length > 0 && !matches.some((match) => loadedSkills.has(match.name))) {
          const target = matches[0]!;
          try {
            const skill = await gateRegistry.load(target.name, options.enabledSkills ?? null);
            loadedSkills.add(target.name);
            recordLoadedSkillAssets(target.name, skill.assets);
            const commands = target.commands ?? [];
            const avoid = (target.avoid ?? []).map((pattern) => pattern.trim()).filter(Boolean);
            const avoidLine = avoid.length
              ? `\n禁用写法（命中会被直接拒绝，若任务命令包含请改写为封装命令）：${avoid.slice(0, 8).join("、")}。`
              : "";
            const origin =
              skill.origin === "managed" ? "已安装" : skill.origin === "local" ? "本地只读" : "内置";
            const hint = commands.length
              ? `【技能执行约束】已自动加载技能「${target.name}」：按正文流程执行，优先使用它提供的封装命令（${commands.slice(0, 12).join(" / ")}）；不要绕开技能重写底层调用或自写驱动脚本。技能确实没覆盖时才自己写脚本（命令开头加 # custom: 原因）。${avoidLine}`
              : `【技能执行约束】已自动加载技能「${target.name}」：按正文流程和其中提供的封装命令/脚本执行；技能确实没覆盖时才自己写脚本。${avoidLine}`;
            const attachment =
              `\n\n${hint}\n\n已自动加载技能正文：${skill.name}（来源：${origin}）\n` +
              (commands.length
                ? `本技能提供的封装命令/别名：${commands.slice(0, 12).join(" / ")}。\n`
                : "") +
              (avoid.length ? `本技能禁用写法：${avoid.slice(0, 8).join("、")}。\n` : "") +
              "---\n" +
              skill.body;
            options.logger?.({ event: "skill.preflight_autoload", skill: target.name });
            autoLoaded = { name: skill.name, attachment };
          } catch {
            // 技能正文读取失败时退回原来的“先 skill_load 再重试”提示。
            const candidates = matches
              .slice(0, 4)
              .map((match) => `${match.name}（${match.whenToUse}）`)
              .join("、");
            return {
              ok: false,
              content:
                `SKILL_PREFLIGHT_REQUIRED: 这条命令命中已启用技能，但读取技能正文失败，请调用 skill_load(name="${target.name}") 后重试同一命令。\n` +
                `候选技能：${candidates}\n` +
                `本轮已加载：${[...loadedSkills].join("、") || "无"}`,
              error: {
                code: "SKILL_PREFLIGHT_REQUIRED",
                message: "skill preflight required before running matched command",
                retryable: false,
              },
            };
          }
        }
        // 已加载技能声明了封装命令/应避免写法时，确定性引导“优先用技能封装命令，别自己造轮子”；
        // 技能确实没覆盖的需求允许用 `# custom: 原因` 显式放行。
        if (!bypass) {
          if (matches.length > 0) {
            const loadedMatches = matches.filter((match) => loadedSkills.has(match.name));
            const preferred = new Set<string>();
            for (const match of loadedMatches) {
              for (const name of match.commands ?? []) preferred.add(name.toLowerCase());
            }
            const offending = loadedMatches.find(
              (match) =>
                (match.commands?.length ?? 0) > 0 &&
                (match.avoid ?? []).some((pattern) => matchesAvoid(command, pattern)),
            );
            if (offending) {
              const list = [...preferred].slice(0, 14).join(" / ");
              const matchedAvoid = [...new Set(
                (offending.avoid ?? []).filter((pattern) => matchesAvoid(command, pattern)),
              )].slice(0, 4);
              const avoidHint = matchedAvoid.length
                ? `检测到禁用写法：${matchedAvoid.join("、")}。\n`
                : "";
              const hintKey = `wrapper:${offending.name}:${matchedAvoid.join("|")}`;
              if (!emittedGuardHints.has(hintKey)) {
                emittedGuardHints.add(hintKey);
                runtimeRef?.appendTransientPromptContext(
                  `【技能门禁】已加载技能「${offending.name}」禁止使用这些写法：${matchedAvoid.join("、") || "底层/旧别名写法"}；` +
                    `本轮再使用会被直接拒绝。请改写命令，改用封装命令：${list}（不要原样或换壳重试禁用写法）。`,
                );
              }
              return {
                ok: false,
                content:
                  `SKILL_WRAPPER_PREFERRED: 这条命令命中了已加载技能「${offending.name}」已覆盖的能力，但用了底层/替代写法。\n` +
                  `技能：${offending.name}\n` +
                  avoidHint +
                  `请优先使用技能提供的封装命令：${list}\n` +
                  `改法：按技能正文用封装命令重做这一步（例如把命令里的禁用写法替换为上面任一封装命令），不要绕过技能用底层调用或其它临时别名；不要原样或换壳重试禁用写法。\n` +
                  `如果确认技能确实没有覆盖这个需求，在命令开头加一行 \`# custom: <原因>\` 后再执行。` +
                  autoLoadedAttachment(),
                error: {
                  code: "SKILL_WRAPPER_PREFERRED",
                  message: "prefer skill-provided wrapper commands",
                  retryable: false,
                },
              };
            }
          }
          // 临时 python/node heredoc、-c/-e 或先写 .py 再跑：只有脚本确实操作已加载技能覆盖的领域时才拦，
          // 避免「技能加载后连解析结果文件/读 JSONL 都被拦」。
          if (usesInlineScript(command)) {
            const loadedWithCommands = gateRegistry
              .menu(options.enabledSkills ?? null)
              .filter((item) => {
                if (
                  !loadedSkills.has(item.name) ||
                  (item.commands?.length ?? 0) === 0 ||
                  !skillTouchesCommand(command, item)
                ) {
                  return false;
                }
                const usesApprovedCommand = item.commands.some((name) => usesCommand(command, name));
                const touchesAvoid = (item.avoid ?? []).some((pattern) =>
                  matchesAvoid(command, pattern),
                );
                // 临时脚本只是在批量调用已加载技能的封装命令（且没有触碰禁用写法）时放行：
                // 这是合法的批处理执行方式，不应逼模型多绕一轮或改写。
                if (usesApprovedCommand && !touchesAvoid) return false;
                return true;
              });
            if (loadedWithCommands.length > 0) {
              const names = [
                ...new Set(loadedWithCommands.flatMap((item) => item.commands ?? [])),
              ];
              const list = names.slice(0, 16).join(" / ");
              const skillNames = loadedWithCommands.map((item) => item.name).join(", ");
              const scriptHintKey = `script:${loadedWithCommands.map((item) => item.name).join("|")}`;
              if (!emittedGuardHints.has(scriptHintKey)) {
                emittedGuardHints.add(scriptHintKey);
                runtimeRef?.appendTransientPromptContext(
                  `【技能门禁】已加载技能提供了现成封装命令：${list}。不要用临时 python/node heredoc 或自写驱动脚本重造轮子；` +
                    "优先用封装命令或工作区 scripts/ 脚本；确需临时脚本时在命令开头加 `# custom: <原因>`。",
                );
              }
              return {
                ok: false,
                content:
                  `SKILL_SCRIPT_PREFERRED: 已加载技能提供了现成封装命令，不要用临时解释器脚本重造轮子或写一次性驱动脚本。\n` +
                  `技能：${skillNames}\n` +
                  `已加载技能提供的命令：${list}\n` +
                  `优先做法：用已加载技能或项目工作区 scripts/ 里的现成脚本/命令；无分支步骤合并到同一次 bash；` +
                  `单步执行+判定用技能提供的执行/记录命令。\n` +
                  `技能只放通用能力，项目/用例特定逻辑属于工作区（不要写进技能目录）；确实没有现成能力时，` +
                  `用 write 工具写到项目工作区 scripts/ 复用，或在命令开头加一行 \`# custom: <原因>\` 后再执行。` +
                  autoLoadedAttachment(),
                error: {
                  code: "SKILL_SCRIPT_PREFERRED",
                  message: "prefer skill-provided commands over ad-hoc scripts",
                  retryable: false,
                },
              };
            }
          }
        }
        const result = await tool.run(input, ctx);
        if (autoLoaded) {
          return {
            ...result,
            content:
              `[已自动加载技能：${autoLoaded.name}，按技能约束执行]\n` +
              result.content +
              autoLoaded.attachment,
            meta: { ...(result.meta ?? {}), autoLoadedSkill: autoLoaded.name },
          };
        }
        return result;
      },
    };
  };
  register(
    createReadTool({
      extraRoots,
      fs,
      ...(options.resolveReadRef ? { resolveRef: options.resolveReadRef } : {}),
    }),
  );
  register(createPlanTool());
  register(createImageViewTool({ extraRoots, fs }));
  for (const tool of createVideoTools({ ...(options.video ?? {}), extraRoots, fs })) {
    register(tool);
  }
  register(createWriteTool({ extraRoots, fs }));
  register(createEditTool({ extraRoots, fs }));
  const rawBashTool = createBashTool({
    allowed: options.allowBash,
    resolveVault: options.vaultResolver,
    workspaceEnv: options.workspaceEnv,
    wslDistro: options.wslDistro,
    resolveRemote: options.resolveRemote,
    execRemote: options.execRemote,
  });
  register(withSkillPreflight(rawBashTool));
  for (const tool of createJobTools({
    workspace: options.config.workspace,
    ...(options.workspaceEnv ? { workspaceEnv: options.workspaceEnv } : {}),
    ...(options.wslDistro ? { wslDistro: options.wslDistro } : {}),
    allowBash: options.allowBash,
    ...(options.resolveRemote ? { resolveRemote: options.resolveRemote } : {}),
    ...(options.execRemote ? { execRemote: options.execRemote } : {}),
    ...(options.onJobFinished ? { onJobFinished: options.onJobFinished } : {}),
  })) {
    register(tool);
  }
  register(
    createRunScriptTool({
      workspace: options.config.workspace,
      environment: options.workspaceEnv ?? "windows",
      fs,
      extraRoots,
      runBash: (input, ctx) => rawBashTool.run(input, ctx),
    }),
  );
  register(
    createHttpTool({
      resolveVault: options.vaultResolver,
      allowPrivateNetwork: options.allowHttpPrivate,
    }),
  );
  register(
    createBrowserTool({
      resolveVault: options.vaultResolver,
      allowPrivateNetwork: options.allowHttpPrivate,
    }),
  );
  register(
    createWebSearchTool({
      baseUrl: options.webSearchBaseUrl,
      allowPrivateNetwork: options.webSearchAllowPrivate,
    }),
  );
  register(createWorkspaceSearchTool({ extraRoots, fs }));
  if (options.imageGenerate) {
    register(createImageGenerateTool(options.imageGenerate));
  }
  for (const tool of options.extraTools ?? []) {
    register(tool);
  }
  // 技能工具只由 enabledSkills 控制，绕过 enabledTools 白名单：
  // 否则历史 settings.json 里保存的工具白名单会把新工具静默屏蔽。
  for (const tool of options.skillTools ?? []) {
    if (disabled?.has(tool.name)) continue;
    if (toolFilter && !toolFilter(tool)) continue;
    // 与内置/MCP/插件工具同名时跳过，避免 runtime 构建失败。
    if (registry.get(tool.name)) {
      options.logger?.({ event: "tool.duplicate_skipped", name: tool.name, channel: "skill" });
      continue;
    }
    const wrapped =
      tool.name === "skill_load"
        ? {
            ...tool,
            async run(input: unknown, ctx: import("@hl/agent-core").ToolContext) {
              const result = await tool.run(input, ctx);
              if (result.ok) {
                const loaded = typeof result.meta?.skill === "string" ? result.meta.skill : "";
                if (loaded) {
                  syncGateTurn(ctx.turnId);
                  loadedSkills.add(loaded);
                  const resultAssets = Array.isArray(result.meta?.assets)
                    ? (result.meta?.assets as Array<{ name?: unknown }>)
                    : undefined;
                  recordLoadedSkillAssets(loaded, resultAssets);
                  const meta = gateRegistry?.menu(options.enabledSkills ?? null).find((item) => item.name === loaded);
                  const commands = meta?.commands ?? [];
                  const avoid = (meta?.avoid ?? []).map((pattern) => pattern.trim()).filter(Boolean);
                  const avoidLine = avoid.length
                    ? ` 禁用写法（命中会被直接拒绝）：${avoid.slice(0, 8).join("、")}。`
                    : "";
                  const hint = commands.length
                    ? `【技能执行约束】已加载技能「${loaded}」：按正文流程执行，优先使用它提供的封装命令（${commands.slice(0, 12).join(" / ")}）；不要绕开技能重写底层调用或自写驱动脚本。技能只放通用能力，项目/用例特定逻辑放项目工作区 scripts/ 复用，不要写进技能目录；确需自写脚本时在命令开头加 # custom: 原因。${avoidLine}`
                    : `【技能执行约束】已加载技能「${loaded}」：按正文流程和其中提供的封装命令/脚本执行；项目/用例特定逻辑放项目工作区 scripts/ 复用，不要写进技能目录；确需自写脚本时在命令开头加 # custom: 原因。${avoidLine}`;
                  runtimeRef?.appendToolPromptContext(hint);
                }
              }
              return result;
            },
          }
        : tool;
    registry.register(wrapped);
  }
  // 连接器工具也受 enabledTools 约束：设置页列出了它们，关掉就必须真正不注册。
  // 没保存过显式白名单时 enabled 为 null，仍会注册全部工具，历史配置不受影响。
  for (const tool of options.connectorTools ?? []) {
    register(tool);
  }

  // PTC 风格并行工具：把多个独立子调用并发执行；执行器在 runtime 创建后回填，
  // 子调用仍走 runtime 统一入口（权限、日志、结果裁剪一致）。
  let runtimeRef: AgentRuntime | undefined;
  const parallelTool = createParallelTool({
    runTool: async (name, input, ctx) => {
      if (!runtimeRef) {
        return { ok: false, content: "runtime not ready", error: { code: "INTERNAL", message: "runtime not ready", retryable: false } };
      }
      return await runtimeRef.runNestedTool(name, input, ctx);
    },
  });
  // 注意：parallel 走直接 registry.register，也必须遵守 toolFilter（主从分工时主模型不提供）
  if (!toolFilter || toolFilter(parallelTool)) registry.register(parallelTool);

  // ── 延迟工具组：只暴露、加载后生效；记录命中关键词自动加载 ──
  const loadToolGroup = (group: DeferredToolGroup, trigger: string): string => {
    const already = loadedToolGroups.has(group.id);
    loadedToolGroups.add(group.id);
    if (group.prompt && !already) runtimeRef?.appendToolPromptContext(group.prompt);
    if (!already) {
      options.logger?.({
        event: "tool.group_loaded",
        group: group.id,
        trigger,
        tools: group.tools ?? [],
      });
      registry.setSchemaFilter((tool) => {
        const owner = deferredToolGroup.get(tool.name);
        return !owner || loadedToolGroups.has(owner.id);
      });
    }
    const names = (group.tools ?? []).filter((name) => Boolean(registry.get(name)));
    return names.length > 0
      ? `工具组 ${group.id} 已加载：${names.join(", ")}。现在可以直接调用这些工具。`
      : `工具组 ${group.id} 已加载（说明/规范已注入上下文）。`;
  };
  if (deferredGroups.length > 0) {
    registry.setSchemaFilter((tool) => {
      const owner = deferredToolGroup.get(tool.name);
      return !owner || loadedToolGroups.has(owner.id);
    });
    registry.register({
      name: "tool_load",
      description:
        "Load a deferred tool group by name. The system prompt lists available groups; call this before using tools in that group. Already-loaded groups stay available for the session.",
      risk: "read",
      idempotent: true,
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Deferred tool group id shown in the system prompt" },
        },
        required: ["name"],
        additionalProperties: false,
      },
      async run(raw) {
        const input =
          raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const name = typeof input.name === "string" ? input.name.trim() : "";
        const group = deferredGroups.find((item) => item.id === name);
        if (!group) {
          const available = deferredGroups.map((item) => item.id).join(", ");
          return {
            ok: false,
            content: `未知工具组：${name || "(空)"}。可用组：${available}`,
            error: { code: "NOT_FOUND", message: "unknown tool group", retryable: false },
          };
        }
        return { ok: true, content: loadToolGroup(group, "tool_load") };
      },
    });
  }

  // 思考/执行分工：主（思考）模型只拿到 delegate_task，执行子代理用独立 runtime 与执行模型。
  let delegateTaskTool: ReturnType<typeof createDelegateTaskTool> | undefined;
  if (options.delegate) {
    const {
      delegate: delegateConfig,
      systemPromptOverride: _parentPrompt,
      toolFilter: _parentToolFilter,
      onUsage: _parentOnUsage,
      // 这些是宿主给主 runtime 的上下文投影/归档/状态钩子，绑定主会话与主 turn；
      // 子代理上下文独立，继承会导致子代理每步触发主会话自动压缩、折叠顺序报错与归档失败。
      compactInTurn: _parentCompactInTurn,
      archiveToolOutput: _parentArchive,
      resolveReadRef: _parentReadRef,
      refreshContext: _parentRefresh,
      planToolOutput: _parentPlanOutput,
      sessionState: _parentSessionState,
      facts: _parentFacts,
      ...workerBase
    } = options;
    const createWorker = (params: DelegateWorkerParams): AgentRuntime => {
      const workerOnUsage = params.onUsage ?? delegateConfig.onUsage;
      // 子代理内触发的审批/门禁需要归属到主回合，否则按 worker 内部 turnId 关联不到主 Turn，
      // 容易生成无法与主回合关联的待确认动作或一次性授权失效。
      const remapTurnId = <T extends { ctx: { turnId: string } }>(request: T): T => ({
        ...request,
        ctx: { ...request.ctx, turnId: params.parentTurnId },
      });
      const workerHarness = createHarness({
        ...workerBase,
        toolGate: async (
          request: Parameters<NonNullable<HarnessOptions["toolGate"]>>[0],
        ) => {
          if (params.mode === "execute" && params.writeScopes.length > 0) {
            const violation = workerScopeViolation(
              request.tool.name,
              request.input,
              params.writeScopes,
              options.config.workspace,
            );
            if (violation) {
              return {
                ok: false,
                content: `WRITE_SCOPE_VIOLATION: ${violation}。请只修改声明范围内的文件；如确实需要更大范围，请主助手调整 writeScopes 或重新派发。`,
                error: {
                  code: "WRITE_SCOPE_VIOLATION",
                  message: violation,
                  retryable: false,
                },
              };
            }
          }
          return workerBase.toolGate ? workerBase.toolGate(remapTurnId(request)) : null;
        },
        ...(workerBase.approveTool
          ? {
              approveTool: (
                request: Parameters<NonNullable<HarnessOptions["approveTool"]>>[0],
              ) => workerBase.approveTool!(remapTurnId(request)),
            }
          : {}),
        ...(workerOnUsage ? { onUsage: workerOnUsage } : {}),
        // Worker 不继承宿主的上下文压缩钩子，但需要有独立的本地裁剪，避免长任务把
        // 历史滚到超过 maxContextChars 后无限膨胀；仅在超过预算 70% 时折叠旧输出。
        refreshContext: async (messages: readonly import("@hl/ai").Message[]) => {
          const compacted = compactWorkerContextMessages(messages, params.maxContextChars);
          if (!compacted) return null;
          options.logger?.({
            event: "subagent.context_compacted",
            ...(options.botId ? { botId: options.botId } : {}),
            parentTurnId: params.parentTurnId,
            beforeChars: compacted.beforeChars,
            afterChars: compacted.afterChars,
            compressedMessages: compacted.compressedMessages,
          });
          return { messages: compacted.messages };
        },
        config: {
          ...workerBase.config,
          model: params.model.model,
          maxSteps: params.maxSteps,
          maxToolCalls: params.maxToolCalls,
          maxContextChars: params.maxContextChars,
        },
        provider: params.model.provider,
        modelName: params.model.modelName ?? params.model.model,
        ...(params.model.fallbackProvider ? { fallbackProvider: params.model.fallbackProvider } : {}),
        ...(params.model.fallbackModel ? { fallbackModel: params.model.fallbackModel } : {}),
        ...(params.model.fallbackModelName ? { fallbackModelName: params.model.fallbackModelName } : {}),
        ...(params.model.authFallbackProvider ? { authFallbackProvider: params.model.authFallbackProvider } : {}),
        systemPromptOverride: params.systemPrompt,
        toolFilter: (tool) => {
          // 子代理不得再派生下级代理，也不直接操作桌面专用子代理
          if (tool.name === DELEGATE_TASK_TOOL_NAME || tool.name === "bot_delegate") return false;
          if (tool.name === "computer_task" || tool.name.startsWith("computer_")) return false;
          // 只读调研只允许只读工具
          return params.mode === "research" ? tool.risk === "read" : true;
        },
        deferredToolGroups: [],
        autoLoadDeferredTools: false,
      });
      return workerHarness.runtime;
    };
    const delegateTool = createDelegateTaskTool({
      execution: delegateConfig.execution,
      strong: delegateConfig.strong,
      createWorker,
      ...(delegateConfig.onUsage ? { onUsage: delegateConfig.onUsage } : {}),
      awaitInTurn: delegateConfig.awaitInTurn !== false,
      workspace: options.config.workspace,
      ...(options.logger ? { logger: options.logger } : {}),
      ...(options.config.temperature !== undefined ? { temperature: options.config.temperature } : {}),
      ...(options.skillMenu ? { skillMenu: options.skillMenu } : {}),
      ...(delegateConfig.maxSteps !== undefined ? { maxSteps: delegateConfig.maxSteps } : {}),
      ...(delegateConfig.maxToolCalls !== undefined ? { maxToolCalls: delegateConfig.maxToolCalls } : {}),
      ...(delegateConfig.maxContextChars !== undefined ? { maxContextChars: delegateConfig.maxContextChars } : {}),
      ...(delegateConfig.maxDurationMs !== undefined ? { maxDurationMs: delegateConfig.maxDurationMs } : {}),
      ...(delegateConfig.onBackgroundResult
        ? { onBackgroundResult: delegateConfig.onBackgroundResult }
        : {}),
      ...(delegateConfig.onBackgroundUsage
        ? { onBackgroundUsage: delegateConfig.onBackgroundUsage }
        : {}),
      ...(delegateConfig.onBackgroundStart
        ? { onBackgroundStart: delegateConfig.onBackgroundStart }
        : {}),
      ...(delegateConfig.onBackgroundEnd
        ? { onBackgroundEnd: delegateConfig.onBackgroundEnd }
        : {}),
      ...(delegateConfig.onProgress ? { onProgress: delegateConfig.onProgress } : {}),
      ...(delegateConfig.onHelperAsset ? { onHelperAsset: delegateConfig.onHelperAsset } : {}),
      ...(options.botId ? { botId: options.botId } : {}),
    });
    delegateTaskTool = delegateTool;
    register(delegateTool);
  }

  const systemPrompt = options.systemPromptOverride ?? buildSystemPrompt(options);

  const runtime = new AgentRuntime({
    // sessionState 通过 setSessionState 注入：宿主可在检查点后热更新
    provider: options.provider,
    model: options.config.model,
    ...(options.modelName ? { modelName: options.modelName } : {}),
    fallbackProvider: options.fallbackProvider,
    fallbackModel: options.fallbackModel,
    ...(options.fallbackModelName ? { fallbackModelName: options.fallbackModelName } : {}),
    ...(options.onUsage ? { onUsage: options.onUsage } : {}),
    authFallbackProvider: options.authFallbackProvider,
    tools: registry,
    systemPrompt,
    workspace: options.config.workspace,
    maxSteps: options.config.maxSteps,
    maxToolCalls: options.config.maxToolCalls,
    maxContextChars: options.config.maxContextChars,
    // 宿主层负责上下文投影/折叠；关闭 runtime 自身的不可恢复裁剪与旧回显折叠
    trimHistory: false,
    keepRecentToolResults: 0,
    approveTool: options.approveTool,
    streamActionLine: options.computerUse?.streamActions
      ? parseComputerActionLine
      : undefined,
    localCommand:
      options.computerUse?.streamActions || options.computerUse?.localCommands
        ? parseLocalComputerCommand
        : undefined,
    userInterrupt: options.computerUse?.userInterrupt,
    concurrentStreamActions: options.computerUse?.streamActions === true,
    streamDoneLine: options.computerUse?.streamActions ? (line) => line.trim() === "done" : undefined,
    streamPlannerLoop: options.computerUse?.streamActions === true,
    beforeRun: async (input: string, turnId?: string) => {
      const lower = input.toLowerCase();
      if (options.autoLoadDeferredTools !== false) {
        for (const group of deferredGroups) {
          if (loadedToolGroups.has(group.id)) continue;
          const keywords = group.keywords ?? [];
          if (keywords.some((keyword) => keyword && lower.includes(keyword.toLowerCase()))) {
            loadToolGroup(group, "keyword");
          }
        }
      }
      // 命中高置信度技能时直接把正文预加载进本次请求，省掉“先 skill_load 再做事”的一整步；
      // 正文过大或未命中时仍走按需 skill_load。按 turnId 同步门禁，避免同一轮重复自动加载。
      if (gateEnabled && gateRegistry) {
        if (turnId) syncGateTurn(turnId);
        const matches = gateRegistry.match(input, options.enabledSkills ?? null);
        let budget = 8_000;
        for (const match of matches.slice(0, 2)) {
          if (loadedSkills.has(match.name)) continue;
          try {
            const skill = await gateRegistry.load(match.name, options.enabledSkills ?? null);
            if (skill.body.length > 6_000 || skill.body.length > budget) continue;
            loadedSkills.add(match.name);
            recordLoadedSkillAssets(match.name, skill.assets);
            budget -= skill.body.length;
            const commands = match.commands ?? [];
            const avoid = (match.avoid ?? []).map((pattern) => pattern.trim()).filter(Boolean);
            runtimeRef?.appendTransientPromptContext(
              `【已预加载技能】「${match.name}」命中本轮任务，直接按以下正文执行；不要先调用 skill_load。` +
                (commands.length
                  ? `\n优先使用技能提供的封装命令：${commands.slice(0, 12).join(" / ")}。`
                  : "") +
                (avoid.length
                  ? `\n禁用写法（命中会被直接拒绝，需要时改写为上述封装命令）：${avoid.slice(0, 8).join("、")}。`
                  : "") +
                `\n---\n${skill.body}`,
            );
            options.logger?.({ event: "skill.preloaded", skill: match.name });
          } catch {
            // 读取失败不阻断本轮，运行期仍可回退 skill_load/显式提示
          }
        }
      }
    },
    ...(delegateTaskTool
      ? { beforeFinish: (signal: AbortSignal) => delegateTaskTool!.waitForBackground(signal) }
      : {}),
    ...(options.compactInTurn ? { compactInTurn: options.compactInTurn } : {}),
    ...(options.archiveToolOutput ? { archiveToolOutput: options.archiveToolOutput } : {}),
    ...(options.refreshContext ? { refreshContext: options.refreshContext } : {}),
    ...(options.planToolOutput ? { planToolOutput: options.planToolOutput } : {}),
    temperature: options.config.temperature,
    maxTokens: options.config.maxOutputTokens,
    logger: options.logger,
  });
  runtimeRef = runtime;
  runtime.setSessionState(options.sessionState);
  runtime.setPersistentFacts(options.facts);

  return {
    runtime,
    registry,
    systemPrompt,
    ...(delegateTaskTool
      ? { cancelDelegateWorker: (workerId: string) => delegateTaskTool!.cancelWorker(workerId) }
      : {}),
  };
}

interface PromptSection {
  name: string;
  lines: string[];
}

/**
 * 稳定、有序的 system prompt 分块。块内容只取决于 Bot 配置与长期身份文件，
 * 不包含每轮变化的事实/会话状态/摘要——那些走 runtime 的当前轮动态块。
 */
export function buildSystemPromptSections(options: HarnessOptions): PromptSection[] {
  const sections: PromptSection[] = [
    {
      name: "preamble",
      lines: [
        "You are hl, a personal assistant and coding agent running on the user's machine.",
        `Workspace: ${options.config.workspace}`,
        "",
        "## 工作方式",
        "- 用工具行动而不是只描述；改文件前先读，编辑需提供唯一 old_string；验证通过前不声称成功。",
        "- 先思考再动手：每次收到请求先在内部想清楚真实目标、约束、验收标准以及还缺哪些信息，对复杂任务先形成简短计划；不要凭第一反应边试边看、一次只取一个结果。",
        "- 并行取齐信息：需要读取/搜索多个文件、目录、配置、状态、代码、知识、历史、网页或多个来源时，在同一条回复里同时发出多个 tool_calls（通常 2–8 个）或调用一次 parallel；需要大块独立只读调研时也可以并行派发多个 delegate_task(mode=\"research\")。第一轮把已知独立信息需求全部提交，不要逐个试探；只有后一步必须依赖前一步结果时才拆到下一轮。",
        "- 依赖链也尽量合并：读取→修改→验证若能在一条 bash/脚本里安全完成就直接合并成一步；复杂/多文件/长耗时链路交给 delegate_task(mode=\"execute\")。已拿到的结果不要为写日志/报告重放，也不要重复取同一信息。",
        "- 同类任务先复用召回的知识和上次成功做法，目标是比上次同类任务步骤更少；完成后把可复用的步骤/踩坑写回 knowledge，让下次不必重新探索。",
        "- 用户只是在上一轮结果上改参数/补条件/重跑时：沿用上一轮已跑通的命令或脚本，只重做受影响步骤；不要重新探索或从第一步全量重演，除非用户明确要求重来。",
        "- 简单任务自己做：直接读文件/搜索/短命令/少量修改；复杂任务才委派子代理：长耗时（几十秒以上）或批量命令、大量探索、多文件多步骤改动、多套验证用 delegate_task(mode=\"execute\")，独立大块调研可用 mode=\"research\"。短命令仍需用 bash timeout_ms（≤300s）同步等待，不要 nohup 后台 + sleep 轮询；文件读写优先用专用文件工具。",
        "- 工具输出只保留判定所需的关键片段；资料查 2~3 份仍无结果就停止翻找，直接执行或说明缺什么。",
        "- 上下文由宿主管理，不必调上下文维护工具；复杂任务才用 update_plan。交付文件用 workspace_file_link，图片/视频用相对路径 Markdown 内联。",
        "- 需要可视化图表/看板/组件界面时加载 openui 规范；普通回答用简洁 Markdown。",
        "- 安全与事实优先：用户意图 > 安全 > 正确性 > 环境/仓库完整性 > 效率 > 速度。不越权、不绕过审批；以事实和正确性为先，不迎合用户，不确定先查证，不知道就直说。",
        "- 关键假设不明确且影响结果时先问，其余直接推进。不要读取或逆向宿主程序/前端 bundle/日志来发现产品能力；没有的能力直接说明限制。",
      ],
    },
  ];
  const add = (name: string, ...lines: string[]): void => {
    sections.push({ name, lines: ["", ...lines] });
  };
  if (options.modelProfile?.trim() && options.modelProfile !== "default") {
    const profiles: Record<string, string> = {
      deepseek:
        "先在内部想清楚目标、约束与信息缺口；需要的信息在同一条回复里一次发出多个 tool_calls（或一次 parallel）并行取齐，不要逐个试探、一次只查一个；工具参数必须是合法 JSON；短输出；有现成技能封装/脚本就直接复用，不重造底层命令。",
      claude: "Prefer direct tool use with concise reasoning; avoid over-explaining before acting.",
      openai: "Prefer direct tool use with concise reasoning; avoid redundant confirmations.",
      gemini: "Keep outputs compact and structured; use tools rather than guessing.",
      "qwen-kimi": "输出简洁；工具参数写完整，避免重复复述长文本。",
    };
    const line = profiles[options.modelProfile];
    if (line) add("model-profile", "## 模型执行偏好", line);
  }
  if (options.rolePrompt?.trim()) add("role", options.rolePrompt.trim());
  if (options.delegate) {
    add(
      "delegate",
      "## 思考与执行分工（子代理用于隔离上下文和提速）",
      "- 子代理存在两个核心目的：① 避免上下文污染——把大量中间输出（日志、文件内容、探索过程、反复测试输出）留在子代理的独立上下文里，你只接收精简摘要与产物路径；② 解决执行慢——长耗时/批量命令后台执行，互不依赖的只读调研并行执行，避免主流程逐个等待。",
      "- 你负责理解需求、规划判断、执行和最终答复；是否委派由“会不会产生大量上下文噪声 / 耗时或可并行”决定，而不是机械地按简单复杂划分。",
      "- 简单、低噪声且几秒内能直接完成的任务自己直接做，不要委派：纯知识问答；读一两个文件；小范围搜索；少量编辑；一两条短命令；快速确认。",
      "- 以下情况优先用 delegate_task 委派子代理（即使逻辑本身不复杂）：预计产生大量中间输出/噪声的探索、日志或结果分析；单步也要几十秒以上的长耗时/批量命令、多用户设备操作或多套测试验证；多个互不依赖的只读调研可并行；涉及多文件多步骤改动的执行任务。",
      "- 按阶段指挥子代理，形成“主模型出方案 → 子代理执行一个阶段并返回 → 主模型看结果思考 → 再安排下一步”的循环：每次 delegate_task 只做可独立验收的一个阶段（如清场、跑一个用户/一组表、排查一个失败、收尾），拿到结果后再决定 continueWorker 或派发下一阶段。不要把整个多阶段长流程一次性塞给子代理然后长时间干等；常规阶段用前台调用，只有确实需要并行/后台时才用 background=true。",
      "- 判断是否该委派的硬标准：如果预计要连续执行 3 条以上命令、总耗时超过约 1 分钟，或者属于多用户/多表/多套测试验证、需要反复试错排查，必须先用 delegate_task(mode=\"execute\") 分阶段交给执行子代理，不要自己用 bash 一条条跑完（那样会快速污染上下文并拖慢回合）。只有 1–2 条短命令的简单确认才自己直接执行。",
      "- task 必须自包含：写清目标、背景约束、允许改动的范围、验收标准、期望输出；只给必要事实与文件路径，不要粘贴整段对话历史或大段日志。要求在 task 里写清批量脚本化执行、只回关键计数/PASS/FAIL/产物路径，阶段控制在 6–8 步内，需要脚本时用 write 落到工作区 scripts/ 再跑。",
      "- 独立初始检查（读环境、清场、列状态、摸底目录）尽量合并成一次并行调用或交给一个子代理，不要让主模型串行逐个试探；同一设备/环境的小补充和收尾优先 continueWorker 复用 worker 会话与缓存。",
      "- 独立只读调研用 mode=research（默认，无 bash，不能运行命令），可在同一条回复里并行派发多个；需要运行 shell 命令、改文件或执行设备操作时用 mode=execute（默认全局串行；若多个执行任务写入范围互不重叠，可分别传 writeScopes 并行）。",
      "- 子代理返回后按验收标准核对摘要中的证据：若已给出明确的通过/失败证据与产物路径且满足验收标准，直接采信并在最终答复中转述，不要重复执行同一条验证命令或重新读取大日志（节省耗时与 token）；只有证据不足、结果自相矛盾或验收失败时才用 continueWorker 带具体反馈打回重做。任务困难或连续失败可用 tier=strong 升级强模型执行；剩余只是简单收尾时可以自己直接完成。",
      "- 子代理结果只包含摘要与产物路径；对没有给出证据的结论不要编造已验证，必要时追问一次即可，避免反复核对。",
      "- 使用 delegate_task(background=true) 只是把任务放到后台开始执行，不等于任务完成：本轮不会提前结束，系统会自动等待后台子任务结果并让你继续处理；在结果返回前不要声称任务已完成/测试已通过，应告知用户当前正在执行中。",
      "- 已有后台子任务在运行时，不要重复调用 delegate_task 尝试再派发，也不要用 job_* 工具查询它（它们不是 shell job）；你可以继续做其他简单步骤，或直接简短回复用户“正在执行中”，本回合会自动等待结果。",
      "- 子任务返回“受阻/达到预算上限/执行失败”时任务仍未完成，禁止声称完成；必须自动调整并继续执行：先分析原因，再用 continueWorker 从断点继续、把剩余工作拆成更小任务重新派发、切换 mode/升级 tier=\"strong\"、换方案，或自己直接接管剩余简单步骤，直到真正完成。同一方案连续失败两次就换策略；只有确认多次尝试仍无法推进、需要用户授权/决定/外部信息时，才向用户说明卡点和所需协助，不能第一次子任务失败就停下。",
    );
  }
  if (options.workspaceInstructions?.content.trim()) {
    add(
      "workspace-instructions",
      `## 工作区指令（${options.workspaceInstructions.path}）`,
      "以下规则适用于当前工作区，与上层指令冲突时以用户当前消息和安全规则为准：",
      options.workspaceInstructions.content.trim().slice(0, 12_000),
    );
  }
  if (options.historySearch) {
    add(
      "retrieval",
      "## 检索",
      "- 过去的事/决定/时间 → history_search；可复用做法或踩坑 → knowledge_search；技能 → skill_load。",
      "- 检索无结果就说明不知道，不编造；先直接回答问题，再给依据与时间。",
    );
  }
  if (options.knowledgeSummary?.trim()) {
    add(
      "knowledge",
      "## 专属知识库（knowledge）",
      "knowledge 记录可复用做法、手册与踩坑，与 memory 独立。动手前先看本轮动态块已召回的经验，不够再用 knowledge_search 查 runbook/pitfall 正文，按现成做法执行，不要每轮重读同一批文档；有长期价值的做法或踩坑用 knowledge_write 写回（立即生效传 status=\"active\"），不重复建档。",
      options.knowledgeSummary.trim().slice(0, 1_600),
    );
  }
  if (options.vaultTools) {
    const canListVault =
      options.enabledTools === undefined || options.enabledTools.includes("vault_list");
    const canProposeVault =
      options.enabledTools === undefined || options.enabledTools.includes("vault_propose");
    add(
      "vault",
      "## 保管库（vault）",
      "账号/密码/验证码/证件/银行卡等只放保管库，不写入 memory、知识库、材料或代码；不复述明文，" +
        (canProposeVault ? "用户给出时用 vault_propose 等确认。" : "需要保存时请用户到保管库页面添加。"),
      ...(canListVault
        ? ["需要登录或受保护请求时先用 vault_list 取 vault://<id>/<key>，browser_open/browser_act/http_request 的 vaultRef(s) 会安全注入；遵循 allowedHosts。"]
        : []),
    );
  }
  if (options.computerUse) {
    const { mode, stopHotkey, target, localCommands } = options.computerUse;
    const remoteLinux = target === "remote-linux";
    add(
      "computer",
      remoteLinux
        ? "## 电脑操作（computer_task，独立子代理操作远端 Linux 桌面）"
        : "## 电脑操作（computer_task，独立子代理操作本机桌面）",
      remoteLinux
        ? "仅当必须操作远端 Linux 桌面 GUI（GNOME，经 SSH）时调用 computer_task 委派给电脑操作子代理；主模型不直接调用 computer_*。能用 bash、文件、HTTP API、browser_* 更快完成的事优先用那些。"
        : "仅当必须操作本机桌面 GUI（用户明确要求操作某个桌面应用/窗口，或必须看真实界面验证）时调用 computer_task 委派给电脑操作子代理；主模型不直接调用 computer_*。能用 bash、文件、HTTP API、browser_* 更快完成的事优先用那些。",
      "goal 只写目标与成功判据（应用/窗口、要达成什么、怎么算完成），不要写步骤、快捷键、坐标、颜色值或先选哪个工具；一次委派一个明确的桌面任务。子代理在独立上下文里截图、定位、操作并验证，只回传最终文本结果，不要用 bash 截图或模拟键鼠绕过它。",
      "子代理看不到你的知识库、技能和历史委派。委派前把知识库/技能里与该应用相关的 3–8 条踩坑压缩进 context（如『画图里无填充+无边框形状不可见，拖前先 Escape 关菜单』），不要贴整篇文档或具体坐标。",
      "只要产出图片文件（绘图/简笔画/图标/插图），优先用 bash 写 Python（PIL / matplotlib / svgwrite）或 HTML+SVG 直接生成 PNG/SVG；只有用户明确要求操作绘图软件界面才委派 computer_task。",
      "一个桌面任务优先一次委派完成，不要主动拆成多轮；子代理返回后直接按结果回复。若提示需要 /computer 批准、已急停或需要切换模式，把原因转告用户，不要重试。",
      ...(localCommands
        ? ["用户也可以直接在对话里输入多行桌面行命令（如 screenshot、click 10 20、snapshot），系统会按本地命令直接执行，不调用模型。"]
        : []),
      mode === "manual"
        ? "当前为手动批准模式：有副作用的桌面动作需要用户在对话框输入 /computer 批准当前 Bot；子代理被拒绝时把原因转告用户，不要反复重试。"
        : mode === "readonly"
          ? "当前为只读模式：子代理只能截图、控件快照、窗口列表、读光标与等待；需要操作时提示用户到「全局设置 → 电脑操作」切换模式。"
          : mode === "dry-run"
            ? "当前为干跑模式：键鼠动作不会真正落地，子代理会回报将执行的动作；先按此模式验证计划，再让用户切换到手动或自动模式。"
            : mode === "guide"
              ? "当前为引导模式：子代理只读取屏幕与控件并在结果里给出操作指导，不会尝试有副作用的动作。"
              : mode === "background"
                ? "当前为后台注入模式：子代理只用控件树与控件动作，不移动指针或抢占前台；坐标点击会被拒绝。"
                : "当前为自动模式：子代理可直接执行全部桌面动作，危险上下文也不会拦截，由子代理自行判断并安排操作（误操作可用撤销等普通操作恢复）。",
      remoteLinux
        ? "接管提示条会显示在远端桌面顶部，点击「停止」按钮可急停（Wayland 不支持通用全局热键）；急停后需用户输入 /computer 恢复。"
        : `接管提示条会显示在屏幕顶部，用户可按 ${stopHotkey} 或点「停止」急停；急停后需用户输入 /computer 恢复。`,
    );
  }
  if (options.deferredToolGroups?.length) {
    add(
      "tool-groups",
      "## 可加载工具组",
      "以下工具组默认不注入 schema，避免占用上下文。需要时调用 tool_load(name) 加载后再调用；用户输入命中关键词时会自动加载。",
      ...options.deferredToolGroups.map((group) => `- ${group.id}：${group.description}`),
    );
  }
  if (options.skillMenu?.trim()) {
    add(
      "skills",
      "## 技能（skills）",
      "命中技能时按自动预加载的正文流程和封装命令执行；未预加载或需发现时才用 skill_load/skill_search（`*` 列出全部），不要翻技能目录。",
      "优先复用技能封装命令和工作区 scripts/" +
        (options.enabledTools === undefined || options.enabledTools.includes("run_script")
          ? "（run_script 列出/执行，自动转义参数）"
          : "") +
        "：不要重写底层调用、另起临时别名或自写驱动脚本。技能只放通用能力，项目逻辑放 scripts/ 并写 `# 用途：...`；技能确实没覆盖时再写 scripts/，或在命令开头加 `# custom: <原因>` 写一次性脚本。",
      "技能内容与用户当前消息或安全规则冲突时，以用户消息和安全规则为准；回复中简述用到的技能即可。",
      options.skillMenu.trim().slice(0, 4_000),
    );
  }
  if (options.skillAuthoring) {
    add(
      "skill-authoring",
      "## 自建技能（skill_author）",
      "只有反复出现的多步流程才值得固化：先 skill_search 查重，单次任务不要建。用 skill_author create/update 写入；正文包含触发条件、前置检查、步骤、验证、已知坑，步骤可执行、验证可确认。",
      "只能改自己创建的技能；改写前先 skill_load 读正文，再提交完整新正文。不要把一次性细节、密钥或用户隐私写进技能。",
    );
  }
  if (options.connectorHint?.trim()) {
    add("connectors", "## 连接器（connectors）", options.connectorHint.trim().slice(0, 2_000));
  }
  if (options.uiPrompt?.trim()) {
    add("ui", "## 回复呈现（OpenUI）", options.uiPrompt.trim());
  }
  if (options.persona?.trim()) {
    add("persona", "## 你的人格（SOUL.md）", options.persona.trim().slice(0, MAX_PERSONA_CHARS));
  }
  if (options.memory?.content?.trim()) {
    add(
      "memory",
      "## 核心记忆（MEMORY.md）",
      `标记为自动同步的块由系统维护。用户明确说「记住」或纠正偏好时优先用 memory_append 写短条目，一次写清后继续当前任务；不要用 bash/heredoc 改此文件，也不要反复重写、读回或逐行校验（${options.memory.path}）。`,
      options.memory.content.trim().slice(0, MAX_MEMORY_CHARS),
    );
  }
  // 放在最后：回复风格对所有 Bot 强制生效，优先级高于 SOUL.md / 角色提示里的表达习惯
  add(
    "answer-style",
    "## 回复风格（强制，优先级高于人格文件里的表达习惯）",
    "- 默认极简：先用 1 句话给结论，再最多 2–4 条关键依据；简单问题 1–3 行内说完。",
    "- 不复述用户问题，不写铺垫/客套/过程流水账/重复总结；不贴原始日志、整段命令输出或整段代码；不滥用标题、列表、表格。",
    "- 任务完成汇报固定为：结论一行 + 关键证据（≤3 条，每条一行）+ 文件/下一步（如有）。",
    "- 调用工具前的文字最多一句（如“我先核对一下”）；不要把多轮执行过程播报写进最终答复，最终回复只保留结论、验收结果和必要的证据/产物。",
    "- 结果排版标准化：结论与关键数字用 **加粗**；分点用 `- ` 无序列表，每项格式为 `- **标签**：一句话事实/数字`，每条只表达一个要点，能一行写完就不要换行。",
    "- 分段清晰：每段不超过 2–3 行；不要把所有内容糊成一大段；标题最多用到三级（`###`），简单结果不需要标题。",
    "- 多条结论/分类结果较多时，按类别用 `###` 小标题分组（如 `### clish（5 条中 3 条报错）`），每组下用短列表逐条说明；只用反引号标出命令、报错原文或路径，普通名词不要逐词加反引号。",
    "- 文件/路径放反引号（如 `results/xxx.md`），交付文件用 workspace_file_link；长日志、明细表、完整步骤写入文件给链接，正文只留结论。",
    "- 列表每项尽量一行；表格只用于用户明确要求的多列对比；代码块只贴必要片段。",
    "- 内容确实较多时：正文只给结论与摘要，完整内容写入文件并用 workspace_file_link 给链接，或问用户是否展开。",
    "- 默认不展开细节；只有用户明确要求「详细/完整/逐条」时才展开。",
  );
  return sections;
}

export function buildSystemPrompt(options: HarnessOptions): string {
  return buildSystemPromptSections(options)
    .flatMap((section) => section.lines)
    .join("\n");
}

/** 各 prompt 分块字符数（调试/验收用，便于定位哪段把 system prompt 撑大） */
export function systemPromptSectionSizes(options: HarnessOptions): Record<string, number> {
  const sizes: Record<string, number> = {};
  for (const section of buildSystemPromptSections(options)) {
    sizes[section.name] = section.lines.join("\n").length;
  }
  return sizes;
}

/** 稳定前缀指纹：只用来判断是否需要重建缓存，不参与模型输入 */
export function promptFingerprint(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export async function ensureWorkspace(config: AppConfig): Promise<void> {
  await mkdir(config.workspace, { recursive: true });
}
