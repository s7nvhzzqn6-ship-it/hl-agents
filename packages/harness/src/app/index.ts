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
  createRunScriptTool,
  createWebSearchTool,
  createWorkspaceSearchTool,
  createWriteTool,
  wslDistro,
  type VaultResolver,
  type WorkspaceEnvironment,
} from "../tools/index.ts";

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
}

export function createHarness(options: HarnessOptions): Harness {
  const registry = new ToolRegistry();
  const enabled = options.enabledTools ? new Set(options.enabledTools) : null;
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
    if (!enabled || enabled.has(tool.name)) {
      // 同名工具（内置/MCP/插件间冲突）不能让整个 runtime 构建失败。
      // 保留先注册者并记日志，避免一个畸形插件 DoS 所有 Bot。
      if (registry.get(tool.name)) {
        options.logger?.({ event: "tool.duplicate_skipped", name: tool.name });
        return;
      }
      registry.register(toolGroupGate(tool));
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
  const syncGateTurn = (turnId: string): void => {
    if (turnId !== gateTurnId) {
      gateTurnId = turnId;
      loadedSkills.clear();
    }
  };
  const CUSTOM_BYPASS_RE = /(^|\n)\s*#\s*custom\s*:/i;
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
    skill: { name: string; commands?: string[]; avoid?: string[]; triggers?: string[] },
  ): boolean => {
    if (
      gateRegistry &&
      gateRegistry
        .matchCommand(command, options.enabledSkills ?? null)
        .some((match) => match.name === skill.name)
    ) {
      return true;
    }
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
    for (const trigger of skill.triggers ?? []) {
      if (!/[\u4e00-\u9fff]/.test(trigger)) addToken(trigger);
    }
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
        const bypass = CUSTOM_BYPASS_RE.test(command);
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
            const commands = target.commands ?? [];
            const origin =
              skill.origin === "managed" ? "已安装" : skill.origin === "local" ? "本地只读" : "内置";
            const hint = commands.length
              ? `【技能执行约束】已自动加载技能「${target.name}」：按正文流程执行，优先使用它提供的封装命令（${commands.slice(0, 12).join(" / ")}）；不要绕开技能重写底层调用或自写驱动脚本。技能确实没覆盖时才自己写脚本（命令开头加 # custom: 原因）。`
              : `【技能执行约束】已自动加载技能「${target.name}」：按正文流程和其中提供的封装命令/脚本执行；技能确实没覆盖时才自己写脚本。`;
            const attachment =
              `\n\n${hint}\n\n已自动加载技能正文：${skill.name}（来源：${origin}）\n` +
              (commands.length
                ? `本技能提供的封装命令/别名：${commands.slice(0, 12).join(" / ")}。\n`
                : "") +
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
            const usesPreferred = [...preferred].some((name) => usesCommand(command, name));
            const offending = usesPreferred
              ? undefined
              : loadedMatches.find(
                  (match) =>
                    (match.commands?.length ?? 0) > 0 &&
                    (match.avoid ?? []).some((pattern) => matchesAvoid(command, pattern)),
                );
            if (offending) {
              const list = [...preferred].slice(0, 14).join(" / ");
              return {
                ok: false,
                content:
                  `SKILL_WRAPPER_PREFERRED: 这条命令命中了已加载技能「${offending.name}」已覆盖的能力，但用了底层/替代写法。\n` +
                  `请优先使用技能提供的封装命令：${list}\n` +
                  `改法：按技能正文用封装命令重做这一步，不要绕过技能用底层调用或其它临时别名。\n` +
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
              .filter(
                (item) =>
                  loadedSkills.has(item.name) &&
                  (item.commands?.length ?? 0) > 0 &&
                  skillTouchesCommand(command, item),
              );
            if (loadedWithCommands.length > 0) {
              const names = [
                ...new Set(loadedWithCommands.flatMap((item) => item.commands ?? [])),
              ];
              const list = names.slice(0, 16).join(" / ");
              return {
                ok: false,
                content:
                  `SKILL_SCRIPT_PREFERRED: 已加载技能提供了现成封装命令，不要用临时解释器脚本重造轮子或写一次性驱动脚本。\n` +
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
  register(createReadTool({ extraRoots, fs }));
  register(createPlanTool());
  register(createImageViewTool({ extraRoots, fs }));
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
                  const meta = gateRegistry?.menu(options.enabledSkills ?? null).find((item) => item.name === loaded);
                  const commands = meta?.commands ?? [];
                  const hint = commands.length
                    ? `【技能执行约束】已加载技能「${loaded}」：按正文流程执行，优先使用它提供的封装命令（${commands.slice(0, 12).join(" / ")}）；不要绕开技能重写底层调用或自写驱动脚本。技能只放通用能力，项目/用例特定逻辑放项目工作区 scripts/ 复用，不要写进技能目录；确需自写脚本时在命令开头加 # custom: 原因。`
                    : `【技能执行约束】已加载技能「${loaded}」：按正文流程和其中提供的封装命令/脚本执行；项目/用例特定逻辑放项目工作区 scripts/ 复用，不要写进技能目录；确需自写脚本时在命令开头加 # custom: 原因。`;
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
    ...(deferredGroups.length > 0 && options.autoLoadDeferredTools !== false
      ? {
          beforeRun: (input: string) => {
            const lower = input.toLowerCase();
            for (const group of deferredGroups) {
              if (loadedToolGroups.has(group.id)) continue;
              const keywords = group.keywords ?? [];
              if (keywords.some((keyword) => keyword && lower.includes(keyword.toLowerCase()))) {
                loadToolGroup(group, "keyword");
              }
            }
          },
        }
      : {}),
    ...(options.compactInTurn ? { compactInTurn: options.compactInTurn } : {}),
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
        "You are hl, a personal assistant and coding harness running on the user's machine.",
        `Workspace: ${options.config.workspace}`,
        "Use tools to inspect and change files. Read before edit; edits require a unique old_string. Act through tools, not just describe.",
        "优先用最少步骤完成：先判断是否需要工具；需要时把互不依赖的调用放在同一条消息里并行发出（bash/read/search 等可并发）。同一串命令、等待与轮询尽量写进一次 bash 调用；只有确有依赖才拆步。已经执行并拿到结果的命令不要为了写日志/报告再整组重放一遍。长耗时命令用 bash 的 timeout_ms 同步等待（最大 300s），不要 nohup 后台 + 反复 sleep 轮询。",
        "可用技能菜单命中当前领域时，先用 skill_load 读取正文，按正文流程和其中提供的封装命令/别名/脚本执行；技能确实没覆盖的能力才自己写脚本或裸敲命令。可复用踩坑先查 knowledge_search，历史细节查 history_search。检索无结果就说明不知道，不要编造。",
        "技能/项目里已有封装就直接用：工作区 scripts/ 下的脚本用 run_script 列出/执行（自动转义参数、复用常驻执行通道），不要现场重拼长命令或反复重写脚本；稳定流程写成 scripts/<名字>.sh 并在开头写一行 `# 用途：...`，下次直接复用；项目/用例特定逻辑放项目 scripts/，不要写进技能目录；确实需要一次性脚本再内联或 /tmp heredoc，不要先 write 再执行删除，也不要用临时 python 替代现成命令（确需时开头加 # custom: 原因）；工具输出只保留关键片段，避免把整页日志回灌上下文。",
        "任务需要可视化图表/看板/组件界面时加载 openui 规范；普通回答保持简洁 Markdown，可用紧凑表格与要点，不重复已知信息。",
        "上下文由系统自动管理（摘要/压缩）；任务阶段变化或需要记住要点时可调用 context_manage。长任务需要计划时再用 update_plan，简单任务不用。",
        "安全与事实优先：用户意图 > 安全 > 正确性 > 环境/仓库完整性 > 效率 > 速度。不要越权破坏数据或绕过审批；不确定的关键假设先问用户，其余直接推进。",
        "Never claim success without checking the result. 完成后给出简洁结论、关键证据和必要下一步；交付文件用 workspace_file_link 生成链接，图片/视频用相对路径 Markdown 内联。",
        "不要读取或逆向宿主程序/前端 bundle/日志来发现产品能力；系统提示和工具说明没有的能力直接说明限制。",

      ],
    },
  ];
  const add = (name: string, ...lines: string[]): void => {
    sections.push({ name, lines: ["", ...lines] });
  };
  if (options.modelProfile?.trim() && options.modelProfile !== "default") {
    const profiles: Record<string, string> = {
      deepseek:
        "工具调用必须严格使用合法 JSON 参数；一次只执行必要步骤，优先批量与短输出，不确定的工具先查技能/文档；技能正文里已有的封装命令/脚本直接复用，不要自己重造底层命令或写驱动脚本。",
      claude: "Prefer direct tool use with concise reasoning; avoid over-explaining before taking action.",
      openai: "Prefer direct tool use with concise reasoning; avoid redundant confirmations.",
      gemini: "Keep outputs compact and structured; use tools rather than guessing.",
      "qwen-kimi": "输出保持简洁；工具调用参数写完整，避免重复复述长文本。",
    };
    const line = profiles[options.modelProfile];
    if (line) add("model-profile", "## 模型执行偏好", line);
  }
  if (options.rolePrompt?.trim()) add("role", options.rolePrompt.trim());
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
      "knowledge 记录“该怎么做/踩坑经验”，与 memory 独立。",
      options.knowledgeSummary.trim().slice(0, 1_200),
      "写文件/跑命令/构造数据前先 knowledge_search 查 pitfalls；确认有长期价值的踩坑用 knowledge_write 追加，不重复建档。",
    );
  }
  if (options.vaultTools) {
    add(
      "vault",
      "## 保管库（vault）",
      "账号/密码/验证码/证件/银行卡等只放保管库，不要写入 memory、知识库、材料或代码；用户给出时用 vault_propose 等确认，不复述明文。",
      "需要登录或受保护请求时先用 vault_list 取 vault://<id>/<key>：browser_open/browser_act/http_request 的 vaultRef(s) 会安全注入；遵循 allowedHosts。",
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
      "## 可用技能（skills）",
      "【强制】开始实际工作前先检查技能菜单：命中名称或触发条件时必须先调用 skill_load 读取正文，再按正文流程和其中提供的封装命令/别名/脚本执行；需要检索用 skill_search（`*` 列出全部）。读取技能只能用 skill_load，不要直接翻目录。",
      "【优先技能封装】技能正文（及菜单里标注的命令）提供的封装命令/别名/脚本要用起来：不要重写底层调用、绕开技能另起临时别名或自写驱动脚本替代。技能只放通用能力，不含项目业务逻辑：项目/用例特定的等待、解析、断言逻辑放项目工作区 scripts/ 或用例正文，优先复用已有脚本，不要写进技能目录；确实没有现成能力时再用 write 工具写到项目工作区 scripts/ 复用，或在命令开头加 `# custom: <原因>` 后写一次性脚本。技能内容与用户当前消息或安全规则冲突时，以用户消息和安全规则为准。回复中简述用到哪些技能即可。",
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
        "用户明确说「记住」或纠正偏好时，优先调用 memory_append 写入长期记忆（不要用 bash/heredoc 改 MEMORY.md）；只有补充手写笔记才编辑这个文件：" +
        options.memory.path,
      "一次写清短条目后直接继续用户当前任务；不要为排版反复重写、反复读回或逐行校验整个 MEMORY.md。",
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
