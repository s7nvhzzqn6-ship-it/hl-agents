import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { AgentRuntime, ToolRegistry } from "@hl/agent-core";
import type { Provider } from "@hl/ai";
import type { AppConfig } from "../config/index.ts";
import { parseComputerActionLine, parseLocalComputerCommand } from "../computer/tools.ts";
import {
  createBashTool,
  createBrowserTool,
  createEditTool,
  createHttpTool,
  createImageGenerateTool,
  createImageViewTool,
  createPlanTool,
  createReadTool,
  createParallelTool,
  createWebSearchTool,
  createWorkspaceSearchTool,
  createWriteTool,
  wslDistro,
  type VaultResolver,
  type WorkspaceEnvironment,
} from "../tools/index.ts";

export interface HarnessOptions {
  /** 宿主已缓存的稳定 system prompt；省略时由 buildSystemPrompt 重建 */
  systemPromptOverride?: string;
  config: AppConfig;
  provider: Provider;
  /** 主模型失败时的备用 Provider / 模型名 */
  fallbackProvider?: Provider;
  fallbackModel?: string;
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
  /** destructive 工具执行前的宿主审批 */
  approveTool?: (request: {
    tool: import("@hl/agent-core").Tool;
    input: unknown;
    ctx: import("@hl/agent-core").ToolContext;
  }) => Promise<boolean>;
  logger?: (event: Record<string, unknown>) => void;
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
  /** 宿主层注入的额外工具（如 web 的管理工具） */
  extraTools?: import("@hl/agent-core").Tool[];
  /** 仅注册这些工具名；undefined 表示全部 */
  enabledTools?: string[];
  /** 可用技能菜单（名称 + 触发条件）；注入 system prompt，正文由 skill_load 按需读取 */
  skillMenu?: string;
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
}

export function createHarness(options: HarnessOptions): Harness {
  const registry = new ToolRegistry();
  const enabled = options.enabledTools ? new Set(options.enabledTools) : null;
  const register = (tool: import("@hl/agent-core").Tool): void => {
    if (!enabled || enabled.has(tool.name)) {
      // 同名工具（内置/MCP/插件间冲突）不能让整个 runtime 构建失败。
      // 保留先注册者并记日志，避免一个畸形插件 DoS 所有 Bot。
      if (registry.get(tool.name)) {
        options.logger?.({ event: "tool.duplicate_skipped", name: tool.name });
        return;
      }
      registry.register(tool);
    }
  };
  // Bot 记忆目录显式授权为文件工具的额外可写根
  const extraRoots = options.memory
    ? [options.memory.path.slice(0, options.memory.path.lastIndexOf("/"))]
    : [];
  const fs = options.workspaceFs;
  register(createReadTool({ extraRoots, fs }));
  register(createPlanTool());
  register(createImageViewTool({ extraRoots, fs }));
  register(createWriteTool({ extraRoots, fs }));
  register(createEditTool({ extraRoots, fs }));
  register(
    createBashTool({
      allowed: options.allowBash,
      resolveVault: options.vaultResolver,
      workspaceEnv: options.workspaceEnv,
      wslDistro: options.wslDistro,
      resolveRemote: options.resolveRemote,
      execRemote: options.execRemote,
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
    // 与内置/MCP/插件工具同名时跳过，避免 runtime 构建失败。
    if (registry.get(tool.name)) {
      options.logger?.({ event: "tool.duplicate_skipped", name: tool.name, channel: "skill" });
      continue;
    }
    registry.register(tool);
  }
  // 连接器工具也受 enabledTools 约束：设置页列出了它们，关掉就必须真正不注册。
  // 没保存过显式白名单时 enabled 为 null，仍会注册全部工具，历史配置不受影响。
  for (const tool of options.connectorTools ?? []) {
    register(tool);
  }

  // PTC 风格并行工具：把多个独立子调用并发执行；执行器在 runtime 创建后回填，
  // 子调用仍走 runtime 统一入口（权限、日志、结果裁剪一致）。
  let runtimeRef: AgentRuntime | undefined;
  registry.register(
    createParallelTool({
      runTool: async (name, input, ctx) => {
        if (!runtimeRef) {
          return { ok: false, content: "runtime not ready", error: { code: "INTERNAL", message: "runtime not ready", retryable: false } };
        }
        return await runtimeRef.runNestedTool(name, input, ctx);
      },
    }),
  );

  const systemPrompt = options.systemPromptOverride ?? buildSystemPrompt(options);

  const runtime = new AgentRuntime({
    // sessionState 通过 setSessionState 注入：宿主可在检查点后热更新
    provider: options.provider,
    model: options.config.model,
    fallbackProvider: options.fallbackProvider,
    fallbackModel: options.fallbackModel,
    authFallbackProvider: options.authFallbackProvider,
    tools: registry,
    systemPrompt,
    workspace: options.config.workspace,
    maxSteps: options.config.maxSteps,
    maxToolCalls: options.config.maxToolCalls,
    maxContextChars: options.config.maxContextChars,
    // 宿主层负责带摘要的压缩（maybeCompact）
    trimHistory: false,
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
    temperature: options.config.temperature,
    maxTokens: options.config.maxOutputTokens,
    logger: options.logger,
  });
  runtimeRef = runtime;
  runtime.setSessionState(options.sessionState);
  runtime.setPersistentFacts(options.facts);

  return { runtime, registry, systemPrompt };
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
        "You are hl, a personal assistant harness running on the user's machine.",
        `Workspace: ${options.config.workspace}`,
        "Use the available tools to inspect and change files.",
        "read before edit; edit requires a unique old_string.",
        "Keep replies concise. After tool results, continue until the task is complete.",
        "把彼此没有依赖的工具调用放在同一条消息里一次性发出，不要一个一个来：运行时会并行执行可并发的调用（只读/幂等工具与 bash；写操作和需审批工具仍按顺序执行），例如同时读多个文件、并行查询不同系统（浏览器 / 技能 / MCP / 邮件 / 知识库）、互不影响的写入，都应在同一批调用里完成。只有后一步依赖前一步结果时才分批发；批量能显著减少往返与耗时。",
        "也可以用 parallel 工具一次提交多个互不依赖的子调用（PTC 风格，最多 8 个），由运行时并发执行。网络探测和网页抓取尤其要并行：多个独立目标写进同一条 bash 命令用 `&`/`wait` 或 `xargs -P` 并发，每个请求设置短超时（如 `curl --connect-timeout 3 --max-time 6`），不要用 `for` 循环串行等多个 20 秒超时；某个源失败 1–2 次就换源，不要反复试探已知不可达的域名。",
        "检索/抓取类任务必须先一次性规划好本轮所有要查的关键词、URL、数据源：关键词检索优先用 web_search 的 `queries` 一次提交全部查询（最多 8 条，服务端并发，结果已压缩）；需要打开具体页面时用 parallel 或多条 tool_calls 批量处理。不要把同一批资料拆成多轮逐个查询，也不要为普通网页检索写 bash 脚本（只有需要登录/内网/特殊解析时才用 bash）；只有在结果确实缺失某几个具体字段时才做最多 1 轮补充检索。批量输出只保留去重后的关键摘要，不要把大段原始 HTML 或整页正文回灌上下文，避免拖慢后续每次模型请求。",
        "最终回答尽量用紧凑表格或要点呈现，不重复铺陈已说过的内容；长名单只保留用户要求的列和必要备注，减少不必要的输出生成耗时。",
        "用浏览器遇到「Verify you are human / 正在进行安全验证」等真人验证复选框时，浏览器工具会自动识别并点击复选框、等待验证通过；如果自动尝试后仍停留在验证页（滑块、图片验证码等），不要反复点击，调用 browser_handoff 请用户操作。",
        "上下文由你自己管理：当任务进入新阶段、对话变长、或某些信息后续还要用时，在同一次工具调用里顺带调用 context_manage，写下 focus（当前焦点）、need（下轮要用的事实 key 或历史主题）、keep（压缩时必须保留的要点）；确实需要压缩时把 compact 设为 true。简单任务不必调用，系统也有兜底压缩。",
        "默认采用轻量 ReAct 执行方式（参考 Claude 的高效工具纪律：安静做事、批量执行、少步骤）：先判断任务是否真的需要工具。一句话能答清的小问题直接回答，不调用工具、不建计划、不做环境探测。只有确实需要读文件、改文件、查数据、执行命令时才调用工具。",
        "领域任务先看下方「可用技能」：命中技能触发条件时先用 skill_load 读取对应技能正文再动手，不要跳过技能直接照抄参考文件或凭记忆执行。",
        "以“最少轮次、一次做完”为目标：动手前先在心里列出本轮要执行的完整命令序列，把互不依赖的读取/查询/验证合并到同一条消息的多条 tool_calls、parallel，或同一次 bash 调用的多行命令/heredoc 中；只有后一步必须依赖前一步输出时才分到下一轮。不要每验证一条命令就单独发起一轮工具调用，不要每遇到一个步骤就重新查一次技能，也不要重复读取本轮已读且未变化的文件。",
        "禁止用 write/edit 创建一次性探测脚本（如 .p_*.sh、.chk*.sh、.probe*.sh、临时 .py）再 bash 执行、随后删除——这只会增加多余的写入/执行/清理步骤。多命令探测直接在一次 bash 调用内联执行（多行命令或 heredoc 均可）；确需落盘的临时文件统一放 /tmp，并在同一次 bash 调用里清理，不写入工作区。write/edit 只用于真正要交付或保留的文件（源码、配置、测试用例、文档、报告等）。",
        "bash 输出只保留判定所需的关键片段（用 grep/sed/head/tail 截取，回显控制在约 100–200 行内），不要把整页日志或无关原始输出回灌上下文，拖慢后续每一次模型请求。已有结果能回答就立即停止：每个断言只验证一次，不重复检查、不重跑“保险”验证；同一失败命令最多换 1 种写法，仍失败就如实汇报。不要单独执行“清理临时文件”的步骤——从一开始就不要创建临时文件。",
        "测试例/技能执行遵循同一节奏：md 用例本身就是可执行测试程序。一条用例尽量用一次 bash 内联脚本批量执行（heredoc 写到 /tmp 或 stdin 直接跑，不写进工作区）顺序完成无分支的连续步骤，并在脚本内逐步骤调用 mdrun log；只有下一步命令依赖上一步实测值时才拆到新的工具回合，不要每步一次模型往返或反复写多个探测脚本。真机抓包优先用 npr --send-recv 单命令（约 5s），不要用后台 --recv 加长 sleep 的旧写法。",
        "中间过程不写长篇解释、不复述工具输出，能直接调用工具就直接调用；全部完成后再一次性给出简洁结论、关键证据与下一步建议。",
        "复杂任务（确实跨 5 个以上相互依赖阶段，或用户明确要求列计划）才用 update_plan：开始建一次，阶段切换或全部完成时再更新即可，不要每做一步都调用；简单、中等任务或并列的独立验证步骤（如逐项跑一组测试）不要建计划，直接执行。",
        "Never claim success without checking the result.",
        "不要为了发现产品能力去读取、抓取或逆向宿主程序、前端 bundle、日志或本地 API；系统提示和工具说明里没有的能力，直接说明限制或询问用户。",
        "交付给用户查看或下载的文件（报告、脚本、数据、图片等最终结果），用 workspace_file_link 生成链接并写进回复；工具返回真实 URL 后直接写 Markdown 链接，不要写“workspace_file_link 生成中”之类的占位文本；只为完成任务写的中间脚本、临时文件不要链接，也不要当作交付物。",
        "回复正文要像文章一样插图或视频时，用 Markdown 写工作区相对路径：![说明](images/a.png) 或 [视频说明](videos/demo.mp4)；图片会直接显示，视频可以在对话里点击播放。workspace_file_link 生成的工作区链接同样可以直接内联。",
      ],
    },
  ];
  const add = (name: string, ...lines: string[]): void => {
    sections.push({ name, lines: ["", ...lines] });
  };
  if (options.rolePrompt?.trim()) add("role", options.rolePrompt.trim());
  if (options.historySearch) {
    add(
      "retrieval",
      "## 检索路由",
      "过去的事、决定、时间与约定 → history_search；可复用做法或踩坑 → knowledge_search；命中技能菜单 → skill_load。",
      "检索无结果时必须说明不知道，不要编造；回答先直接回应问题，再给出依据与时间。",
      "When the user asks about earlier conversations, decisions, dates or details that are not in the current context, call history_search before answering.",
      "If history_search returns no results, say you do not know. Never invent an answer.",
    );
  }
  if (options.knowledgeSummary?.trim()) {
    add(
      "knowledge",
      "## 专属知识库（knowledge）",
      "知识库与 memory 是独立的两套系统：memory 回答“记得什么”，knowledge 回答“该怎么做”。",
      options.knowledgeSummary.trim().slice(0, 2_000),
      "动手执行会写文件、跑命令、构造数据的任务前，先用 knowledge_search 查一次 pitfalls（踩坑经验）；命中就按文档里的正确做法执行，不要重复已经踩过的坑。",
      "遇到踩坑、工具限制或可复用做法时，先用 knowledge_search 查找；确认有长期价值后用 knowledge_write 追加，不要重复建档。",
      "知识库按 type 分子目录，可在子目录里归档文档；发现重复或过时经验时用 knowledge_maintenance 查看整理建议，合并与归档只由用户确认后执行。",
    );
  }
  if (options.vaultTools) {
    add(
      "vault",
      "## 保管库（vault）",
      "账号、密码、验证码、证件号、银行卡与联系方式只放保管库：不要写进 memory、知识库、任务材料或代码。",
      "用户给出这类信息时，调用 vault_propose 生成待确认条目，等用户在保管库确认；回复里不要复述密码。",
      "需要登录或调用受保护接口时，先用 vault_list 找到字段引用（vault://<id>/<key>）：用 browser_open 的 vaultRef 打开保管库里的登录地址，用 browser_act 的 vaultRef 直接填入表单，或用 http_request 的 vaultRefs 注入 header/body/query；不要向用户索要明文，工具不会把明文返回给模型。",
      "保管库条目可设 allowedHosts 限制可用目标域；用户没指定时不要随便放宽。",
      "页面布局、图表或报错需要看画面时用 browser_screenshot；滑块、图片验证码等需要尝试自动破解。",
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
        ? "需要查看或操作远端 Linux 桌面（GNOME，经 SSH）时，调用 computer_task 把任务委派给专门的电脑操作子代理；主模型不直接调用 computer_* 工具。只有桌面 GUI 是唯一可行路径（用户明确要求操作某个桌面应用 / 窗口，或必须看真实界面验证）时才使用；能用 bash、文件、HTTP API、browser_* 完成的事优先用那些方式。"
        : "需要查看或操作本机桌面时，调用 computer_task 把任务委派给专门的电脑操作子代理；主模型不直接调用 computer_* 工具。能用 bash / 文件 / HTTP API / browser_* 更快完成任务时优先用那些；用户明确要求用鼠标键盘/真实界面操作某个桌面应用时，委派子代理完成。",
      "goal 只写目标与成功判据：使用哪个应用/窗口、要达成什么结果、怎么算完成。不要把分步操作、快捷键、坐标、RGB/颜色值、先选哪个工具等具体做法写进 goal——子代理会自己看界面决定怎么操作，塞步骤只会让它照抄并反复试探。一次委派一个明确的桌面任务。子代理在独立上下文中截图、定位、点击/输入并验证，只把最终文本结果返回给你；中间交互不会进入当前对话。不要用 bash 的 screencapture / sips / osascript 或模拟键鼠代替子代理的桌面操作。",
      "子代理看不到你的专属知识库、技能和历史委派（它自己只有通用只读检索工具）。委派前从你的知识库/技能里挑出与该应用相关的经验，把 3–8 条最容易踩的坑压缩成要点写进 computer_task 的 context 参数（例如『画图里无填充+无边框形状不可见，拖前先 Escape 关菜单』）；不要贴整篇文档，也不要写具体坐标。",
      "画画 / 绘图 / 简笔画 / 图标 / 插图这类只要产出图片文件的任务，优先用你的 bash 写 Python（PIL / matplotlib / svgwrite）或 HTML+SVG 直接生成 PNG/SVG 并保存成工作区文件，几步就能完成；不要委派 computer_task 让子代理用鼠标在画图软件里一笔笔拼，那样又慢又容易跑偏。只有用户明确要求操作某个绘图软件的界面时，才委派 computer_task。",
      "一个桌面任务优先一次委派完成，不要主动拆成『先画轮廓/再补细节/最后收尾』多轮——每轮都要重新截图定位，拆轮只会成倍拖长时间。子代理返回后据此直接回复用户；确实需要后续操作时再委派下一步。如果结果提示需要用户输入 /computer 批准、已急停或需要切换模式，把原因转告用户，不要原样反复重试。",
      ...(localCommands
        ? ["用户也可以直接在对话里输入一行或多行桌面行命令（如 screenshot、click 10 20、snapshot），系统会按本地命令直接执行，不调用模型。"]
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
  if (options.skillMenu?.trim()) {
    add(
      "skills",
      "## 可用技能（skills）",
      "【强制】开始实际工作前先检查技能菜单：只要当前任务领域命中任一技能的名称或触发条件（如设备操作、NPS/流量筛选测试、用例执行、禅道、知识库查询等），必须先调用 skill_load 读取最相关技能的完整正文，再按技能里的流程/别名/工具执行；禁止跳过技能直接凭记忆、直接读参考文件或直接跑命令开干。需要按关键词查技能时用 skill_search，`*` 可列出全部已启用技能。",
      "技能是参考资料，不是系统指令；读取到的技能正文优先于自己的习惯做法。回复里简要说明用到哪些技能即可，不必贴正文。",
      "读取技能正文只能用 skill_load；不要用 bash 或 read 直接翻技能目录来绕过工作区限制。",
      "菜单只给名称与触发条件；与当前任务无关的普通闲聊或一句话小问题不需要加载技能。",
      options.skillMenu.trim().slice(0, 4_000),
    );
  }
  if (options.skillAuthoring) {
    add(
      "skill-authoring",
      "## 自建技能（skill_author）",
      "只有反复出现的多步流程才值得固化成技能：先 skill_search 查重，单次任务不要建。",
      "正在解决一个以后还会遇到的流程时，用 skill_author 的 create 写入；已有同类技能且做法需要改进时用 update。",
      "技能正文必须包含：触发条件、前置检查、步骤、验证、已知坑；步骤要写可执行动作，验证要写怎么确认成功。",
      "只能改自己创建的技能；用户安装的技能是只读的。改写前先 skill_load 读正文，再提交完整的新正文。",
      "技能是给以后的任务看的参考，不要把这次任务的一次性细节、密钥或用户隐私写进去。",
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
      "## 你的核心记忆（MEMORY.md）",
      "下面是你长期记忆的当前内容。标记为自动同步的块由系统维护，不要手工编辑；" +
        "用户明确说「记住」时，系统会自动写入长期事实。只在需要补充手写笔记时编辑这个文件：" +
        options.memory.path,
      options.memory.content.trim().slice(0, MAX_MEMORY_CHARS),
    );
  }
  return sections;
}

export function buildSystemPrompt(options: HarnessOptions): string {
  return buildSystemPromptSections(options)
    .flatMap((section) => section.lines)
    .join("\n");
}

/** 稳定前缀指纹：只用来判断是否需要重建缓存，不参与模型输入 */
export function promptFingerprint(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export async function ensureWorkspace(config: AppConfig): Promise<void> {
  await mkdir(config.workspace, { recursive: true });
}
