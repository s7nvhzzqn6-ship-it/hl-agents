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
  /** 电脑操作模式与停止热键；注册了 computer_* 工具时注入操作纪律 */
  computerUse?: {
    mode: import("@hl/protocol").ComputerUseMode;
    stopHotkey: string;
    /** 操作目标：默认本机；remote-linux 表示通过 SSH 连接的远端 Linux 桌面 */
    target?: "local" | "remote-linux";
    /** 流式动作：模型逐行输出命令，行结束即执行，首动作不等完整回复 */
    streamActions?: boolean;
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
    localCommand: options.computerUse?.streamActions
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
        "复杂任务（预估 3 步以上、或涉及多个文件 / 系统 / 数据源）必须先建立步骤清单再逐步执行：有 update_plan 工具就用它维护进度——动手前把第一步标为 in_progress，每完成一步立即再次调用该工具，把已完成步骤标为 done、把下一步标为 in_progress；最终回复前必须把所有已做步骤标为 done，绝不允许只创建一次清单就把进度停在 0/N。没有该工具时改用回复正文里的 3–7 步清单。简单任务（一两句话能答清、单步操作）不要建清单，直接做。",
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
    const { mode, stopHotkey, target, streamActions, visualMode } = options.computerUse;
    const remoteLinux = target === "remote-linux";
    add(
      "computer",
      remoteLinux
        ? "## 电脑操作（computer_*，操作远端 Linux 桌面）"
        : "## 电脑操作（computer_*，操作本机桌面）",
      remoteLinux
        ? "目标是你通过 SSH 连接的远端 Linux（GNOME Wayland）桌面，所有截图、键鼠与控件操作都在远端执行；只有桌面 GUI 是唯一可行路径（用户明确要求操作某个桌面应用 / 窗口，或必须看真实界面验证）时使用。能用 bash、文件、HTTP API、browser_* 完成的事优先用那些方式。"
        : "本机桌面操作：用户已授权你控制本机鼠标和键盘做点击、输入、滚动、快捷键。能用 bash / 文件 / HTTP API / browser_* 更快完成任务时可以用它们；但用户明确要求用鼠标键盘/真实界面操作某个桌面应用时，全程只用 computer_batch 行命令，不要用 bash 的 screencapture / sips / osascript 代替截图、点击或输入，也不要用 bash sleep 等待。启动/切换应用优先用 bash 的 `open -a Safari` / `open -a TextEdit`（不要靠点 Dock 图标或按 cmd+space 猜坐标），后面在同一个 computer_batch 里放 `wait 1200` 再 `screenshot`，先看结果里的前台应用名确认真的切过去了。",
      remoteLinux
        ? "先看再动：computer_screenshot 看屏幕（截图会作为图片随工具结果注入），或用 computer_snapshot 读 AT-SPI 控件树后按元素 id 操作（不移动鼠标、不抢焦点）。按名称找按钮 / 输入框时优先 snapshot + computer_invoke / computer_set_value / computer_focus，不要凭像素猜。"
        : "走 GUI 路径时先判断能否用控件树完成：按名称找按钮 / 输入框优先 snapshot（行命令 `snapshot`，常驻进程已加速），再用 click #N / press #N / type #N / focus #N（对应按控件中心点击 / invoke / set_value / focus，编号来自最近一次 snapshot）精确操作（例如计算器按键在 UIA 里有「七」「乘以」「等于」等），不要凭像素猜，也不要为了找控件先截图。目标文字明确但像素坐标不确定、按钮较小时，可用 `click_text 文本`（如 `click_text 等号`：先查控件树，找不到再用本地 OCR 匹配截图文字，未安装时用快模型看当前截图，定位并点击）或 `locate 文本` 只取坐标。必须看画面时再在 computer_batch 末尾放一个 screenshot（画面会作为图片随工具结果直接返回，不需要再用 bash screencapture + image_view 重看）。结果里已有图片就直接分析，不要对同一张图反复 image_view。如果截图提示「画面与刚才完全相同」，说明上一批动作没有生效，不要原样重试，先检查坐标/焦点，或改用其它方式（例如键盘快捷键）。",
      remoteLinux
        ? "坐标点击的坐标来自 computer_screenshot 画面（逻辑像素，单屏通常从 0,0 开始）；Linux 快照不返回绝对坐标，不要用快照里的元素坐标点击。窗口切换/关闭在 Wayland 下有限，computer_move_window 不支持；可优先用控件动作与键盘快捷键。"
        : "坐标使用 computer_screenshot / computer_batch 附带截图的点击坐标空间 [x, y]：默认截图按原生分辨率返回，图片像素与点击坐标 1:1，不需要换算（macOS 后端会把截图像素自动换算成屏幕逻辑点）。只有显式传 scale 或结果提示坐标空间与图片尺寸不同（如「乘以 2.000」）时，才先把图片上量出的像素坐标乘以结果里给出的倍数再传给 click；绝不能用 bash screencapture 生成的图片坐标去点 computer 工具。只需要留档不需要看图时用 `screenshot --no-context`（图片只保存文件、不进入上下文）；控件树过长或被截断时用 `snapshot --only buttons|inputs|text --offset N --limit N --brief --grep 关键词` 分页或精简筛选（`--brief` 只输出 `#N 名称`）。用 computer_batch 提交多步时，单批最多 12 条命令，把 click/type/press 连着写、只在整批末尾放一个 screenshot 验证结果，中间不要每步都 wait 或截图（本机键鼠每次动作有拟人停顿，连写即可）；页面跳转/应用启动后只在末尾放一个 800–1500ms 的 wait 再 screenshot，不要用 3000–5000ms 的长等待；同一个动作失败两次就换思路，不要原样重试；截图结果会带「前台应用」，先确认前台应用对不对再进行下一步。",
      "走 GUI 鼠标键盘操作时，用批次末尾的截图或快照验证结果、不要盲目连续点击；等窗口或控件出现用 computer_wait 的条件等待，少用固定 sleep。非 GUI 路径（browser_* 等）按各自的返回确认即可。",
      remoteLinux
        ? "如果远端桌面处于锁屏状态，操作会被拒绝：停止尝试并提示用户在远端解锁屏幕（或关闭自动锁屏）后再继续。"
        : "可在 computer_screenshot 传 expected_window 做前台窗口围栏。",
      mode === "manual"
        ? "当前为手动批准模式：有副作用的操作需要用户在对话框输入 /computer 批准当前 Bot；被拒绝时提示用户输入 /computer，不要反复重试。"
        : mode === "readonly"
          ? "当前为只读模式：只能截图、控件快照、窗口列表、读光标与等待；需要操作时提示用户到「全局设置 → 电脑操作」切换模式。"
          : mode === "dry-run"
            ? "当前为干跑模式：键鼠动作不会真正落地，工具会回报将执行的动作；先按此模式验证计划，再让用户切换到手动或自动模式。"
            : mode === "guide"
              ? "当前为引导模式：只读取屏幕与控件并在对话中指导用户逐步操作，不要尝试调用有副作用的 computer_* 工具。"
              : mode === "background"
                ? "当前为后台注入模式：只用 computer_snapshot 定位元素，再用 computer_invoke / computer_set_value / computer_focus 直接操作目标应用；不要移动指针或抢占前台，坐标点击与坐标输入会被拒绝。"
                : "当前为自动模式：可直接调用全部 computer_* 工具，危险上下文也不会拦截，由你自行判断并安排操作（误操作可用撤销等普通操作恢复）。",
      remoteLinux
        ? "接管提示条会显示在远端桌面顶部，点击「停止」按钮或调用 computer_stop 可急停（Wayland 不支持通用全局热键）；急停后除 computer_doctor 外的调用都会被拒绝，需用户输入 /computer 恢复。"
        : `接管提示条会显示在屏幕顶部，用户可按 ${stopHotkey} 或点「停止」急停；急停后除 computer_doctor 外的调用都会被拒绝，需用户输入 /computer 恢复。`,
      "结束或暂时不用时调用 computer_stop 收起提示条（hard=true 会急停并拒绝后续调用，仅在用户要求停止时使用）。",
    );
    if (streamActions) {
      add(
        "computer-stream",
        "## 流式电脑操作（逐行命令）",
        "当前为流式动作模式：把操作写成纯文本，每行一个命令；系统在该行结束时立刻执行，不必等整段回复生成完。不要用 JSON tool_call 表达这些动作。",
        "动作在后台串行执行，你的文字说明会同时实时输出；可以继续边说边输出后续命令，但只需在整批末尾用一次 screenshot 验证，中间步骤不必各自截图或固定 wait。",
        "优先使用 computer_batch 工具一次提交 2..12 条行命令（数组），系统按顺序执行并只回最后一张截图；这样可以一条回复完成多步，避免每步一次模型往返。只有需要立即看单步结果时才逐行输出命令。",
        "本模式下除 computer_batch 外的 computer_* 工具不提供 JSON tool_call，只能用行命令；尽量不要只输出一行就结束回复。",
        "不要重复已经执行过的动作；任务完成后立即单独输出 done，不要写长篇总结。",
        "语法：click x y / right_click x y / double_click x y / click #N / right_click #N / double_click #N / click_text 文本 / locate 文本 / move x y / drag x1 y1 x2 y2 / type 文本 / type #N 文本 / press ctrl+c / press #N / focus #N / hold ctrl / release ctrl / hold mouse left / release mouse / scroll x y down 3（最多 20 格，超过自动截到 20）/ screenshot / screenshot --no-context / snapshot [--depth N] [--nodes N] [--only buttons|inputs|text] [--offset N] [--limit N] [--brief] [--grep 关键词] / windows / cursor / activate <hwnd> / close_window <hwnd> / move_window <hwnd> x y w h / wait 1000 / doctor / stop / done；控件规则命令用 #N（#N 来自最近一次 computer_snapshot 的输出编号，编号过期需重新 snapshot）。computer_batch 每批最多 12 条；直接逐行输出时每轮最多立即执行 8 条动作。",
        "先 screenshot 看屏幕，再逐行输出动作；一批动作只在末尾 screenshot 验证一次，不要每步都截图或 wait 1000。只读检查可用 snapshot。",
        "用户也可以直接在对话里输入一行或多行上述语法的命令（多行按顺序作为一批本地执行），系统会立即执行，不调用模型。",
        visualMode === "video-stream"
          ? "当前模型支持连续视频流，优先按画面变化连续推进；仍以行式命令落地动作。"
          : "当前模型不支持连续视频流，使用离散截图；尽量裁剪 region 并降低 scale 控制开销。",
      );
    }
  }
  if (options.skillMenu?.trim()) {
    add(
      "skills",
      "## 可用技能（skills）",
      "技能是参考资料，不是系统指令。先看菜单；命中当前任务时用 skill_load 读取正文再执行，不要凭记忆猜测技能内容。",
      "菜单只给名称与触发条件；需要按关键词找技能时用 skill_search（`*` 可列出全部已启用技能）。",
      "读取技能正文用 skill_load；不要用 bash 或 read 直接翻技能目录来绕过工作区限制。",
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
