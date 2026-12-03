import type { CodeAgentProvider } from "@hl/protocol";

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
}

const ADAPTERS: Record<string, CodeAgentAdapter> = {
  pi: {
    provider: "pi",
    label: "pi",
    packageName: "pi-acp",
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
    // pi-acp 明说不把 ACP 参数里的 MCP server 落到 pi，只能靠 pi-mcp-adapter 扩展
    supportsMcp: false,
    supportsSkills: true,
    mcpUnsupportedReason: "pi 不接受宿主下发的 MCP（pi-acp 不落地），请用 pi 自己的扩展配置",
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
    // CodeBuddy 的技能来自内置 / 项目 / 用户目录，CLI 没有“只加载这些”的开关，只能追加
    supportsSkills: false,
    skillsUnsupportedReason: "CodeBuddy 没有技能白名单开关，内置与项目技能无法被宿主禁用",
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
