import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  acquireWorkspaceAttach,
  adapterFor,
  anyInstalling,
  attachSession,
  CodeAgentConfigStore,
  CodeAgentSessionStore,
  configEnv,
  configView,
  installAdapter,
  isProvider,
  listAdapters,
  listProviderViews,
  normalizeProviderConfig,
  piFallbackModel,
  probeAdapterBinary,
  releaseWorkspaceAttach,
  resolveAgentRuntimeEnv,
  resolveExecutorModel,
  resolvePiModelId,
  updateAdapter,
  type AttachedSession,
} from "@hl/code-agents";
import { runtimeWorkspace, wslDistro } from "@hl/harness";
import type { AppConfig, SkillRegistry } from "@hl/harness";
import type { AgentRuntimeEnv } from "@hl/code-agents";
import type { WorkspaceEnvironment } from "@hl/contracts";
import type {
  CodeAgentConfigView,
  CodeAgentProvider,
  CodeAgentProviderConfig,
  CodeAgentProviderView,
  CodeAgentProvidersView,
} from "@hl/contracts";
import type { BotSettings, ModelEntry } from "./settings.ts";
import type { ConversationStore } from "./store.ts";
import type { CredentialVault } from "@hl/domain-security";
import { HttpError } from "@hl/contracts";

/** pi 各家 provider 对应的 API key 环境变量名 */
export const PI_KEY_ENV: Record<string, string> = {
  deepseek: "DEEPSEEK_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GOOGLE_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  qwen: "DASHSCOPE_API_KEY",
  kimi: "MOONSHOT_API_KEY",
};

/**
 * pi 默认 HTTP idle 超时是 300 秒，再叠加自动重试，一次模型请求卡住就会
 * 拖到约 10 分钟，正好撞上任务的 10 分钟总超时。收紧到 60 秒、最多重试
 * 一次，让 provider 自己先超时/重试，避免简单任务被一次卡住拖死。
 */
const PI_HTTP_IDLE_TIMEOUT_MS = 60_000;
const PI_RETRY_MAX = 1;

interface Ctx {
  config: AppConfig;
  store: ConversationStore;
  vault: CredentialVault;
  codeAgentSessions: CodeAgentSessionStore;
  codeAgentConfigs: CodeAgentConfigStore;
  codeAgentViews: CodeAgentProviderView[];
  codeAgentViewsWsl: CodeAgentProviderView[];
  codeAgentViewsRemote: CodeAgentProviderView[];
  skills: { wslSupported(): boolean };
  codeAgentEnvByProvider: Record<string, Record<string, string>>;
  /** 执行手配置里真正填了 key 的 provider；没填的才允许 Bot 模型条目/全局兜底 */
  codeAgentOwnKeyProviders: Set<CodeAgentProvider>;
  codeAgentOptionsByProvider: Record<string, Record<string, string>>;
  codeAgentModelsByProvider: Record<string, string>;
  codeAgentTimeoutsByProvider: Record<string, { taskTimeoutMs?: number; idleTimeoutMs?: number }>;
  /** 全局模型条目：Bot 保存的是条目名，执行手需要实际模型 ID */
  models: ModelEntry[];
  /** web 设置里的默认模型名（区别于 config.yaml 的启动模型） */
  model: string;
  codeAgentEffective: Map<CodeAgentProvider, number>;
  codeAgentRevision: number;
  attachedSessions: Map<string, AttachedSession>;
  ensureState(botId: string): Promise<{ profile: BotSettings }>;
  prepareBotSkillRegistry(
    profile: BotSettings,
    env: WorkspaceEnvironment,
  ): Promise<SkillRegistry>;
  codeAgentCapabilitiesFor(
    profile: BotSettings,
    env: WorkspaceEnvironment,
  ): Partial<Record<import("@hl/contracts").CodeAgentProvider, import("@hl/contracts").CodeAgentCapabilitySettings>> | undefined;
  broadcastHost(event: import("@hl/contracts").HostEvent): void;
  remoteRegistry(): import("./remote-registry.ts").RemoteRegistry;
  refreshCodeAgentViews(): Promise<CodeAgentProvidersView>;
  codeAgentProvidersView(): CodeAgentProvidersView;
  refreshCodeAgentProvider(
    provider: string,
    environment?: WorkspaceEnvironment,
    connectionId?: string,
  ): Promise<CodeAgentProviderView>;
  prepareCodeAgentEnv(): Promise<void>;
  rebuildChangedRuntimes(): void;
  codeAgentConfigView(provider: string): Promise<CodeAgentConfigView>;
  codeAgentLaunch(
    botId: string,
    settings: import("@hl/contracts").CodeAgentSettings,
    capabilities?: Partial<
      Record<import("@hl/contracts").CodeAgentProvider, import("@hl/contracts").CodeAgentCapabilitySettings>
    >,
    workspaceEnv?: WorkspaceEnvironment,
    skillRegistry?: SkillRegistry,
    connectionId?: string,
  ): Promise<{ args?: string[]; env?: Record<string, string> }>;
}

/** 按环境解析执行手运行时；remote 时从注册表解析已保存的连接（默认取第一个） */
async function runtimeForEnv(
  ctx: Pick<Ctx, "remoteRegistry">,
  environment: WorkspaceEnvironment,
  connectionId?: string,
): Promise<AgentRuntimeEnv> {
  if (environment === "remote") {
    const id = connectionId ?? ctx.remoteRegistry().list()[0]?.id;
    const remote = id ? await ctx.remoteRegistry().resolve(id) : undefined;
    if (!remote) throw new HttpError(422, "CONNECTION_REQUIRED", "remote environment needs a connection");
    // 探测一次真实 home，供 binaryPath 显示与命令拼接用；失败则保留 $HOME 占位，
    // 连接管理器的 exec 会在执行前展开。
    try {
      const { getRemoteConnections } = await import("@hl/harness");
      remote.home = await getRemoteConnections().home(remote);
    } catch {
      // ignore
    }
    return resolveAgentRuntimeEnv("remote", remote);
  }
  return resolveAgentRuntimeEnv(environment);
}

/**
 * 执行手凭据优先级：执行手(pi)自己的配置 → 该 Bot 选中的模型条目 → 宿主全局。
 *
 * prepareCodeAgentEnv 已经把「执行手配置 → 全局」写进 codeAgentEnvByProvider；
 * 这里只在执行手没单独配置 key 时，用 Bot 的模型条目 key 覆盖掉全局兜底。
 */
export function codeAgentEnvForBot(
  provider: CodeAgentProvider,
  botModel: ModelEntry | undefined,
  globalEnv: Record<string, string> | undefined,
  ownKeyConfigured: boolean,
): Record<string, string> | undefined {
  if (!globalEnv || provider !== "pi" || ownKeyConfigured || !botModel?.apiKey) return globalEnv;
  const modelProvider = (botModel.provider ?? "deepseek").toLowerCase();
  const envName = PI_KEY_ENV[modelProvider] ?? "DEEPSEEK_API_KEY";
  return { ...globalEnv, [envName]: botModel.apiKey };
}

/**
 * 判断 Bot 模型条目是否需要覆盖 pi 的 provider/baseUrl。
 *
 * pi 的 provider 与 baseUrl 只能从 PI_CODING_AGENT_DIR 里的 settings.json / models.json
 * 读取，而全局配置目录只在启动时生成一次。只有条目显式改了 provider / baseUrl / key
 * 时才需要单独的目录，避免给每个 Bot 都落盘一份配置。
 */
export function resolveBotPiConfig(options: {
  botModel: ModelEntry | undefined;
  globalProvider: string;
  globalBaseUrl?: string;
  ownKeyConfigured: boolean;
}): { provider: string; baseUrl?: string; apiKey?: string } | undefined {
  const { botModel, globalProvider, globalBaseUrl, ownKeyConfigured } = options;
  if (!botModel || ownKeyConfigured) return undefined;
  const provider = (botModel.provider ?? globalProvider).toLowerCase();
  const baseUrl = botModel.baseUrl?.trim() || undefined;
  const apiKey = botModel.apiKey?.trim() || undefined;
  if (
    !apiKey &&
    provider === globalProvider.toLowerCase() &&
    (!baseUrl || baseUrl === globalBaseUrl)
  ) {
    return undefined;
  }
  return {
    provider,
    ...(baseUrl && baseUrl !== globalBaseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
  };
}

/** 编码执行手：全局配置、安装探测、会话记录与终端接管。 */
export const codeAgentApi = {
  async refreshCodeAgentViews(this: Ctx): Promise<CodeAgentProvidersView> {
    this.codeAgentViews = await listProviderViews();
    this.codeAgentViewsWsl = this.skills.wslSupported()
      ? await listProviderViews(await resolveAgentRuntimeEnv("wsl")).catch(() => [])
      : [];
    // remote：用第一个已保存连接探测一次，避免远端标签页初始为空。
    // 多连接场景下用户可在该连接下点单项「重新检测」刷新（走 refreshCodeAgentProvider）。
    const firstRemote = this.remoteRegistry().list()[0]?.id;
    this.codeAgentViewsRemote = [];
    if (firstRemote) {
      const remoteRuntime = await runtimeForEnv(this, "remote", firstRemote).catch(() => undefined);
      if (remoteRuntime) {
        this.codeAgentViewsRemote = await listProviderViews(remoteRuntime).catch(() => []);
      }
    }
    return this.codeAgentProvidersView();
  },

  /** 两个环境的探测结果并列，供面板分别展示与安装 */
  codeAgentProvidersView(this: Ctx): CodeAgentProvidersView {
    const supported = this.skills.wslSupported();
    return {
      windows: this.codeAgentViews,
      wsl: this.codeAgentViewsWsl,
      remote: this.codeAgentViewsRemote,
      hostPlatform: process.platform,
      wslSupported: supported,
      wslDistro: supported ? wslDistro() : undefined,
      remoteSupported: true,
    };
  },

  /**
   * 按 provider 重建执行手子进程环境与会话选项。
   *
   * 三条来源：全局配置（Vault 引用 / 端点 / 模型）→ 宿主主模型凭据（未单独配置时兜底）
   * → adapter 自带 env。密钥只以环境变量形式进子进程，绝不写进任何配置文件。
   */
  async prepareCodeAgentEnv(this: Ctx, ): Promise<void> {
    // 跟随数据目录而不是硬编码 homedir：测试用临时 dataDir 时不会污染真实配置
    const agentsRoot = path.join(this.store.root, "..", "code-agents");
    const piDir = path.join(agentsRoot, "pi-config");
    const envs: Record<string, Record<string, string>> = {};
    const opts: Record<string, Record<string, string>> = {};
    const models: Record<string, string> = {};
    const timeouts: Record<string, { taskTimeoutMs?: number; idleTimeoutMs?: number }> = {};
    const effective = new Map<CodeAgentProvider, number>();
    const ownKeys = new Set<CodeAgentProvider>();

    for (const adapter of listAdapters()) {
      const provider = adapter.provider;
      const config = (await this.codeAgentConfigs.read(provider)) ?? undefined;
      const env: Record<string, string> = { ...configEnv(config ?? null) };

      if (provider === "pi") {
        env.PI_CODING_AGENT_DIR = piDir;
        const modelProvider = config?.modelProvider ?? this.config.provider ?? "deepseek";
        const envName = PI_KEY_ENV[modelProvider] ?? "DEEPSEEK_API_KEY";
        const secret = config?.apiKeyRef
          ? await this.vault.resolve(config.apiKeyRef).catch(() => null)
          : null;
        if (secret) ownKeys.add(provider);
        env[envName] = secret ?? this.config.apiKey;

        try {
          await mkdir(piDir, { recursive: true });
          await writeFile(
            path.join(piDir, "settings.json"),
            `${JSON.stringify(
              {
                defaultProvider: modelProvider,
                defaultModel: resolvePiModelId(
                  config?.defaultModel ?? piFallbackModel(this.config.model),
                ),
                quietStartup: true,
                httpIdleTimeoutMs: PI_HTTP_IDLE_TIMEOUT_MS,
                retry: {
                  maxRetries: PI_RETRY_MAX,
                  provider: {
                    timeoutMs: PI_HTTP_IDLE_TIMEOUT_MS,
                    maxRetries: 0,
                  },
                },
              },
              null,
              2,
            )}\n`,
            "utf8",
          );
          // baseUrl 写进隔离目录的 models.json；不写 apiKey，避免明文落盘。
          // 执行手没单独填地址时，用宿主默认模型条目的地址兜底——否则内网 key
          // 会打到模型厂商的官方端点，返回 401 并被当成"空结果"。
          const baseUrl =
            config?.baseUrl ??
            this.models.find((entry) => entry.name === this.model)?.baseUrl;
          if (baseUrl) {
            await writeFile(
              path.join(piDir, "models.json"),
              `${JSON.stringify(
                { providers: { [modelProvider]: { baseUrl } } },
                null,
                2,
              )}\n`,
              "utf8",
            );
          }
        } catch {
          // 配置目录不可写时仍继续：执行手可能用自己的登录态
        }
        if (config?.thinking) opts[provider] = { thought_level: config.thinking };
        else {
          // pi 默认是 high，简单编码/构包任务会被大量推理拖慢并放大账单。
          // 用户没有显式配置时用 low，需要更强推理可在执行手配置里改回 high。
          opts[provider] = { thought_level: "low" };
        }
      } else if (provider === "codebuddy") {
        if (config?.apiKeyRef) {
          const secret = await this.vault.resolve(config.apiKeyRef).catch(() => null);
          if (secret) {
            env.CODEBUDDY_API_KEY = secret;
            ownKeys.add(provider);
          }
        }
        if (config?.sandbox !== undefined) {
          opts[provider] = { sandbox: config.sandbox ? "true" : "false" };
        }
      }

      envs[provider] = env;
      if (config?.defaultModel) {
        models[provider] =
          provider === "pi" ? resolvePiModelId(config.defaultModel) : config.defaultModel;
      }
      timeouts[provider] = {
        ...(config?.taskTimeoutSeconds
          ? { taskTimeoutMs: config.taskTimeoutSeconds * 1000 }
          : {}),
        ...(config?.idleTimeoutSeconds
          ? { idleTimeoutMs: config.idleTimeoutSeconds * 1000 }
          : {}),
      };
      if (config?.updatedAt) effective.set(provider, config.updatedAt);
    }

    this.codeAgentEnvByProvider = envs;
    this.codeAgentOwnKeyProviders = ownKeys;
    this.codeAgentOptionsByProvider = opts;
    this.codeAgentModelsByProvider = models;
    this.codeAgentTimeoutsByProvider = timeouts;
    this.codeAgentEffective = effective;
  },

  /**
   * 为单个 Bot 生成隔离的 pi 配置目录，让 provider / baseUrl / 凭据三者对齐。
   *
   * 全局 pi-config 在启动时生成，不随 Bot 切换；若 Bot 模型条目自带 key、或换了
   * provider / baseUrl，只靠环境变量改 key 会让 pi 仍按全局 defaultProvider 读错变量
   * （例如 bot 配 qwen 写 DASHSCOPE_API_KEY，pi 却读 DEEPSEEK_API_KEY）。这里按 Bot
   * 生成一份 settings.json / models.json，并把 key 写到匹配 defaultProvider 的变量。
   * 密钥只走环境变量，不落盘。
   */
  async prepareBotPiEnv(
    this: Ctx,
    botId: string,
    botModel: ModelEntry | undefined,
    model: string | undefined,
    toAgentPath: (value: string) => string,
  ): Promise<Record<string, string>> {
    const config = (await this.codeAgentConfigs.read("pi")) ?? undefined;
    const globalProvider = config?.modelProvider ?? this.config.provider ?? "deepseek";
    const globalBaseUrl =
      config?.baseUrl ?? this.models.find((entry) => entry.name === this.model)?.baseUrl;
    const override = resolveBotPiConfig({
      botModel,
      globalProvider,
      globalBaseUrl,
      ownKeyConfigured: this.codeAgentOwnKeyProviders.has("pi"),
    });
    if (!override) return {};

    const piDir = path.join(this.store.root, "..", "code-agents", "pi-config");
    const dir = path.join(piDir, "bots", botId.replace(/[^A-Za-z0-9_-]/g, "_"));
    await mkdir(dir, { recursive: true });

    const fallbackSettings = {
      quietStartup: true,
      httpIdleTimeoutMs: PI_HTTP_IDLE_TIMEOUT_MS,
      retry: {
        maxRetries: PI_RETRY_MAX,
        provider: { timeoutMs: PI_HTTP_IDLE_TIMEOUT_MS, maxRetries: 0 },
      },
    };
    let settings: Record<string, unknown> = fallbackSettings;
    try {
      const raw = JSON.parse(await readFile(path.join(piDir, "settings.json"), "utf8")) as Record<
        string,
        unknown
      >;
      if (raw && typeof raw === "object") settings = raw;
    } catch {
      // 全局目录不可写时仍保留执行手默认超时设置
    }
    await writeFile(
      path.join(dir, "settings.json"),
      `${JSON.stringify(
        {
          ...settings,
          defaultProvider: override.provider,
          ...(model ? { defaultModel: resolvePiModelId(model) } : {}),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await writeFile(
      path.join(dir, "models.json"),
      `${JSON.stringify(
        { providers: { [override.provider]: { baseUrl: override.baseUrl ?? globalBaseUrl } } },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const env: Record<string, string> = { PI_CODING_AGENT_DIR: toAgentPath(dir) };
    const envName = PI_KEY_ENV[override.provider] ?? "DEEPSEEK_API_KEY";
    // Bot 条目没写 key 时沿用宿主全局 key，避免换了 provider 却拿不到任何凭据
    env[envName] = override.apiKey ?? this.config.apiKey;
    return env;
  },

  /** 读取某家的配置视图；密钥只回布尔，不回明文 */
  async codeAgentConfigView(this: Ctx, provider: string): Promise<CodeAgentConfigView> {
    const adapter = adapterFor(provider);
    if (!adapter) throw new HttpError(404, "UNKNOWN_PROVIDER", "code agent provider not found");
    const config = (await this.codeAgentConfigs.read(adapter.provider)) ?? undefined;
    let hasApiKey = false;
    let apiKeyLabel: string | undefined;
    if (config?.apiKeyRef) {
      const item = await this.vault.get(config.apiKeyRef);
      hasApiKey = Boolean(item);
      apiKeyLabel = item?.title;
    }
    const appliedAt = this.codeAgentEffective.get(adapter.provider);
    return configView(config ?? null, adapter.provider, {
      hasApiKey,
      apiKeyLabel,
      effective: Boolean(config?.updatedAt && appliedAt === config.updatedAt),
    });
  },

  /**
   * 更新某家的全局配置。apiKey 明文单独走 Vault，配置里只存引用。
   * 传空字符串 apiKey 表示清除凭据；不传表示保持原样。
   */
  async updateCodeAgentConfig(this: Ctx, 
    provider: string,
    input: Record<string, unknown> & { apiKey?: string },
  ): Promise<CodeAgentConfigView> {
    const adapter = adapterFor(provider);
    if (!adapter) throw new HttpError(404, "UNKNOWN_PROVIDER", "code agent provider not found");
    const previous = (await this.codeAgentConfigs.read(adapter.provider)) ?? undefined;
    const next = normalizeProviderConfig(adapter.provider, input, previous);

    if ("apiKey" in input) {
      const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
      if (!apiKey) {
        if (previous?.apiKeyRef) await this.vault.remove(previous.apiKeyRef).catch(() => undefined);
        delete next.apiKeyRef;
      } else {
        const title = `${adapter.label} API key`;
        const existing = previous?.apiKeyRef ? await this.vault.get(previous.apiKeyRef) : null;
        const item = existing
          ? await this.vault.update(existing.id, {
              kind: "secret",
              title,
              fields: [{ key: "secret", label: "API key", value: apiKey, secret: true }],
              tags: ["code-agent"],
            })
          : await this.vault.create({
              kind: "secret",
              title,
              fields: [{ key: "secret", label: "API key", value: apiKey, secret: true }],
              tags: ["code-agent"],
              createdBy: "user",
            });
        if (item) next.apiKeyRef = `vault://${item.id}/secret`;
      }
    }

    await this.codeAgentConfigs.write(adapter.provider, next);
    this.codeAgentRevision += 1;
    await this.prepareCodeAgentEnv();
    // 运行时在创建时就捕获了模型与环境，配置变更后必须重建才能生效。
    this.rebuildChangedRuntimes();
    return await this.codeAgentConfigView(adapter.provider);
  },

  async resetCodeAgentConfig(this: Ctx, provider: string): Promise<CodeAgentConfigView> {
    const adapter = adapterFor(provider);
    if (!adapter) throw new HttpError(404, "UNKNOWN_PROVIDER", "code agent provider not found");
    const previous = await this.codeAgentConfigs.read(adapter.provider);
    if (previous?.apiKeyRef) await this.vault.remove(previous.apiKeyRef).catch(() => undefined);
    await this.codeAgentConfigs.remove(adapter.provider);
    this.codeAgentRevision += 1;
    await this.prepareCodeAgentEnv();
    this.rebuildChangedRuntimes();
    return await this.codeAgentConfigView(adapter.provider);
  },

  codeAgentProviderViews(this: Ctx, ): CodeAgentProviderView[] {
    return this.codeAgentViews;
  },

  /** 某 Bot 的执行记录列表；按 provider 过滤，避免切换执行手后串台 */
  async codeAgentRuns(this: Ctx, 
    botId: string,
    provider?: string,
  ): Promise<Array<{ taskId: string; updatedAt: number; bytes: number; provider?: CodeAgentProvider }>> {
    await this.ensureState(botId);
    const match = provider && isProvider(provider) ? provider : undefined;
    return await this.codeAgentSessions.listRuns(botId, match);
  },

  /** 某条执行的完整日志；只允许读该 Bot 自己的记录 */
  async codeAgentRunLog(this: Ctx, botId: string, taskId: string): Promise<string | null> {
    await this.ensureState(botId);
    return await this.codeAgentSessions.readRun(botId, taskId);
  },

  /** 终端接管：用 session/load 续接同一会话，不新建 */
  async attachCodeAgent(this: Ctx, botId: string): Promise<{ id: string; sessionId: string; provider: string }> {
    const state = await this.ensureState(botId);
    const settings = state.profile.codeAgent;
    if (!settings) throw new HttpError(422, "NO_CODE_AGENT", "该 Bot 没有挂载编码执行手");
    if (this.attachedSessions.has(botId)) {
      throw new HttpError(409, "ALREADY_ATTACHED", "该 Bot 已有一个接管会话");
    }
    const stored = await this.codeAgentSessions.read(botId);
    if (!stored || stored.provider !== settings.provider) {
      throw new HttpError(422, "NO_SESSION", "还没有可接管的会话，先让 Bot 派一次活");
    }
    // 与 code_task 路径保持一致：WSL 工作目录要转成宿主可访问的 UNC 路径
    const workspace = runtimeWorkspace(
      state.profile.workspace,
      state.profile.workspaceEnv ?? "windows",
    );
    if (!acquireWorkspaceAttach(workspace)) {
      throw new HttpError(409, "WORKSPACE_BUSY", "该 workspace 正有任务运行，稍后再试");
    }

    let attachedId = "";
    try {
      const env = state.profile.workspaceEnv ?? "windows";
      const skillRegistry = await this.prepareBotSkillRegistry(state.profile, env);
      const launch = await this.codeAgentLaunch(
        botId,
        settings,
        this.codeAgentCapabilitiesFor(state.profile, env),
        env,
        skillRegistry,
      );
      const attached = await attachSession({
        botId,
        provider: settings.provider,
        sessionId: stored.sessionId,
        workspace,
        permission: settings.permission,
        model: resolveExecutorModel(settings.provider, {
          configured: settings.model,
          globalDefault: this.codeAgentModelsByProvider[settings.provider],
          botModel: this.models.find((entry) => entry.name === state.profile.model)?.model,
        }),
        extraEnv: {
          ...codeAgentEnvForBot(
            settings.provider,
            this.models.find((entry) => entry.name === state.profile.model),
            this.codeAgentEnvByProvider[settings.provider],
            this.codeAgentOwnKeyProviders.has(settings.provider),
          ),
          ...(launch.env ?? {}),
        },
        agentArgs: launch.args,
        configOptions: this.codeAgentOptionsByProvider[settings.provider],
        runtime: await resolveAgentRuntimeEnv(state.profile.workspaceEnv ?? "windows"),
        onEvent: (event) =>
          this.broadcastHost({
            type: "code_agent.attach_event",
            botId,
            sessionId: attachedId,
            event,
          }),
      });
      attachedId = attached.id;
      this.attachedSessions.set(botId, attached);
      return { id: attachedId, sessionId: stored.sessionId, provider: settings.provider };
    } catch (error) {
      releaseWorkspaceAttach(workspace);
      throw error;
    }
  },

  /** 向被接管的会话发一条消息 */
  async sendToCodeAgent(this: Ctx, botId: string, text: string): Promise<{ stopReason: string; text: string }> {
    const attached = this.attachedSessions.get(botId);
    if (!attached) throw new HttpError(404, "NOT_ATTACHED", "该 Bot 没有被接管的会话");
    return await attached.send(text);
  },

  async cancelCodeAgent(this: Ctx, botId: string): Promise<void> {
    const attached = this.attachedSessions.get(botId);
    if (!attached) throw new HttpError(404, "NOT_ATTACHED", "该 Bot 没有被接管的会话");
    await attached.cancel();
  },

  async detachCodeAgent(this: Ctx, botId: string): Promise<{ sessionId: string; summary: string }> {
    const attached = this.attachedSessions.get(botId);
    if (!attached) throw new HttpError(404, "NOT_ATTACHED", "该 Bot 没有被接管的会话");
    const sessionId = attached.sessionId;
    attached.close();
    this.attachedSessions.delete(botId);
    releaseWorkspaceAttach(attached.workspace);
    const stored = await this.codeAgentSessions.read(botId);
    await this.codeAgentSessions.write(botId, {
      provider: attached.provider,
      sessionId,
      workspace: attached.workspace,
      updatedAt: Date.now(),
      ...(stored?.usage ? { usage: stored.usage } : {}),
      summary: "用户终端接管期间的操作",
      configRevision: this.codeAgentRevision,
    });
    return { sessionId, summary: "已退出接管，会话保留" };
  },

  /** 深度重测一家：会真的跑一次 --version，只给「重新检测」按钮用 */
  async refreshCodeAgentProvider(
    this: Ctx,
    provider: string,
    environment: WorkspaceEnvironment = "windows",
    connectionId?: string,
  ): Promise<CodeAgentProviderView> {
    const adapter = adapterFor(provider);
    if (!adapter) throw new HttpError(404, "UNKNOWN_PROVIDER", "code agent provider not found");
    const runtime: AgentRuntimeEnv = await runtimeForEnv(this, environment, connectionId);
    const probe = await probeAdapterBinary(adapter, runtime);
    const view: CodeAgentProviderView = {
      provider: adapter.provider,
      label: adapter.label,
      status: probe.status,
      version: probe.version,
      binaryPath: probe.binaryPath,
      supportsReadOnly: adapter.supportsReadOnly,
      routesFs: adapter.routesFs,
      tools: adapter.tools,
      supportsMcp: adapter.supportsMcp,
      supportsSkills: adapter.supportsSkills,
      mcpUnsupportedReason: adapter.mcpUnsupportedReason,
      skillsUnsupportedReason: adapter.skillsUnsupportedReason,
      hint: probe.hint,
    };
    const target =
      environment === "wsl"
        ? this.codeAgentViewsWsl
        : environment === "remote"
          ? this.codeAgentViewsRemote
          : this.codeAgentViews;
    const index = target.findIndex((entry) => entry.provider === provider);
    if (index >= 0) target[index] = view;
    else if (environment === "wsl") this.codeAgentViewsWsl = [...target, view];
    else if (environment === "remote") this.codeAgentViewsRemote = [...target, view];
    else this.codeAgentViews = [...target, view];
    return view;
  },

  /**
   * 安装一家执行手。
   * 包名只能由 adapterFor 从服务端注册表取，绝不接受调用方传入 —— 否则等于开放任意代码执行。
   */
  async installCodeAgent(
    this: Ctx,
    provider: string,
    environment: WorkspaceEnvironment = "windows",
    connectionId?: string,
  ): Promise<{ ok: boolean; version?: string; message?: string }> {
    const adapter = adapterFor(provider);
    if (!adapter) throw new HttpError(404, "UNKNOWN_PROVIDER", "code agent provider not found");
    if (anyInstalling()) throw new HttpError(409, "INSTALL_BUSY", "已有安装任务在进行中");
    const runtime: AgentRuntimeEnv = await runtimeForEnv(this, environment, connectionId);
    const result = await installAdapter(
      adapter,
      (progress) => {
        this.broadcastHost({
          type: "code_agent.install",
          provider,
          phase: progress.phase,
          message: progress.message,
          version: progress.version,
        });
      },
      runtime,
    );
    if (environment === "remote") {
      await this.refreshCodeAgentProvider(provider, "remote", connectionId).catch(() => undefined);
    } else {
      await this.refreshCodeAgentViews();
    }
    return result;
  },

  /**
   * 「检测更新」：对比真实 CLI 版本与 npm 最新版，有新版本就升级。
   * 包名同样只来自服务端注册表；失败时抛 HttpError，成功返回新视图与结果消息。
   */
  async updateCodeAgent(
    this: Ctx,
    provider: string,
    environment: WorkspaceEnvironment = "windows",
    connectionId?: string,
  ): Promise<{ view: CodeAgentProviderView; updated: boolean; message: string }> {
    const adapter = adapterFor(provider);
    if (!adapter) throw new HttpError(404, "UNKNOWN_PROVIDER", "code agent provider not found");
    const runtime: AgentRuntimeEnv = await runtimeForEnv(this, environment, connectionId);
    const result = await updateAdapter(
      adapter,
      (progress) => {
        this.broadcastHost({
          type: "code_agent.install",
          provider,
          phase: progress.phase,
          message: progress.message,
        });
      },
      runtime,
    );
    if (!result.ok) {
      throw new HttpError(500, "UPDATE_FAILED", result.message);
    }
    const view = await this.refreshCodeAgentProvider(provider, environment);
    return { view, updated: result.updated, message: result.message };
  },

};

export type CodeAgentApi = {
  [K in keyof typeof codeAgentApi]: (...args: Parameters<(typeof codeAgentApi)[K]>) => ReturnType<(typeof codeAgentApi)[K]>;
};
