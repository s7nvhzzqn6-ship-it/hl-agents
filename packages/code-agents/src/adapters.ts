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
