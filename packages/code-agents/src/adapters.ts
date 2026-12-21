import type { CodeAgentProvider } from "@hl/contracts";

/**
 * 一家编码执行手的启动描述。
 *
 * `routesFs` / `supportsReadOnly` 是能力标记，必须按 P0 实测填写，不能对各家做同一个假设：
 * 走代理的 provider 会被 resolveWorkspacePath 拦住写越界；不走代理的只能靠它自己的 sandbox。
 */
export interface CodeAgentAdapter {
  provider: CodeAgentProvider;
  label: string;
  /** npm 包名：安装端点只从这里取值，绝不接受客户端传参 */
  packageName: string;
  /** 随主包一起安装的附加包（如 pi 的 MCP 扩展） */
  extraPackages?: string[];
  /** node_modules/.bin 下的可执行名 */
  bin: string;
  args: string[];
  /** 是否把 fs/terminal 操作代理给客户端 */
  routesFs: boolean;
  /** 是否提供只读模式 */
  supportsReadOnly: boolean;
  /** 只读档对应的 session mode id（provider 特有的字符串） */
  readOnlyMode?: string;
  /** 可写档对应的 session mode id */
  writeMode?: string;
  /** 用户没选模型时的默认值（provider 自己的模型 id） */
  defaultModel?: string;
  env?: Record<string, string>;
  /** 宿主能下发的内置工具名；空数组表示不能限制工具 */
  tools: string[];
  /** 宿主能否强制限定 MCP server（忽略执行手自己的 MCP 配置） */
  supportsMcp: boolean;
  /** 宿主能否强制限定 Skills（忽略执行手自己的技能发现） */
  supportsSkills: boolean;
  /** 不支持的原因，直接展示给用户 */
  mcpUnsupportedReason?: string;
  skillsUnsupportedReason?: string;
  /** 「检测更新」要升级的包；global 表示装到全局 npm。缺省为 [packageName]（本地 prefix） */
  updateTargets?: Array<{ name: string; global?: boolean }>;
  /** 探测真实 CLI 版本的命令（pi 的 bin 是桥接器 pi-acp，版本要问 pi 本体） */
  cliVersionBin?: string;
}

const ADAPTERS: Record<string, CodeAgentAdapter> = {
  pi: {
    provider: "pi",
    label: "pi",
    packageName: "pi-acp",
    extraPackages: ["pi-mcp-adapter"],
    bin: "pi-acp",
    args: [],
    // 实测（pi 0.84.2 + pi-acp 0.0.35，DeepSeek 后端）：
    // initialize / session/new / session/prompt 全部走通，但 fs/*、terminal/*、
    // session/request_permission 回调次数都是 0 —— pi 自己读写文件、自己批准工具调用。
    // 所以 resolveWorkspacePath 对它不生效，边界只由 cwd 保证。
    routesFs: false,
    // session/new 只返回 configOptions(model / thought_level)，没有 modes，无法设只读档
    supportsReadOnly: false,
    // pi 的 --tools / --skill 由 pi-acp 的启动命令注入（包装脚本），ACP 层没有这些开关
    tools: ["read", "write", "edit", "bash", "grep", "find", "ls"],
    // MCP 通过 pi-mcp-adapter 扩展落地：包装脚本 -e 加载扩展 + --mcp-config 指向
    // 宿主生成的配置，并设置 PI_MCP_CONFIG_MODE=exclusive 让适配器只读这份配置
    supportsMcp: true,
    supportsSkills: true,
    // pi 本体是全局安装的 CLI；pi-acp 只是桥接器。版本与更新都以 pi 本体为准
    cliVersionBin: "pi",
    updateTargets: [
      { name: "@earendil-works/pi-coding-agent", global: true },
      { name: "pi-acp" },
      { name: "pi-mcp-adapter" },
    ],
  },
  codebuddy: {
    provider: "codebuddy",
    label: "CodeBuddy",
    packageName: "@tencent-ai/codebuddy-code",
    bin: "codebuddy",
    args: ["--acp"],
    // 实测（codebuddy 2.188.0 + DeepSeek-V4.1-Flash）：fs/write_text_file 会被调用、
    // 每次写文件/执行命令前都会发 session/request_permission —— ACP 的能力反转真的生效，
    // 所以 resolveWorkspacePath 对它是硬边界。
    routesFs: true,
    // session/new 返回 7 种 modes：default/acceptEdits/plan/auto/dontAsk/bypassPermissions/fullAccess
    // plan = 只分析不改文件不执行命令。注意：plan 模式下它会请求 ExitPlanMode 试图提权，
    // 必须由 readOnlyPolicy 拒绝，否则只读形同虚设。
    supportsReadOnly: true,
    readOnlyMode: "plan",
    writeMode: "default",
    defaultModel: "deepseek-v4.1-flash",
    env: { DISABLE_AUTOUPDATER: "1" },
    // 与 CLI 的 --tools 取值一致；白名单外的一律不加载
    tools: [
      "Bash",
      "Edit",
      "Read",
      "Write",
      "Glob",
      "Grep",
      "WebFetch",
      "WebSearch",
      "Task",
      "NotebookEdit",
      "TodoWrite",
    ],
    supportsMcp: true,
    // CLI 没有 --skill 开关，但技能发现完全由目录决定：宿主用隔离的
    // CODEBUDDY_CONFIG_DIR / PROJECT_CONFIG_DIR / BUILTIN_SKILLS_DIR 关掉自动发现，
    // 再把勾选的技能目录通过 CODEBUDDY_SESSION_SKILL_DIRS 显式注入，实现严格白名单。
    supportsSkills: true,
  },
};

/** v1 已实现的 provider；加一家只需在 ADAPTERS 里补一条并加到这里 */
export const IMPLEMENTED_PROVIDERS: CodeAgentProvider[] = ["pi", "codebuddy"];

export function listAdapters(): CodeAgentAdapter[] {
  return IMPLEMENTED_PROVIDERS.map((provider) => ADAPTERS[provider]).filter(
    (adapter): adapter is CodeAgentAdapter => Boolean(adapter),
  );
}

export function adapterFor(provider: string): CodeAgentAdapter | undefined {
  if (!IMPLEMENTED_PROVIDERS.includes(provider as CodeAgentProvider)) return undefined;
  return ADAPTERS[provider];
}

export function isProvider(value: unknown): value is CodeAgentProvider {
  return typeof value === "string" && IMPLEMENTED_PROVIDERS.includes(value as CodeAgentProvider);
}
