import { randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import { brotliCompress, gzip, gzipSync, constants as zlibConstants } from "node:zlib";
import { WebSocketServer, type WebSocket } from "ws";
import { GatewayLink, type GatewayLinkOptions } from "./gateway-link.ts";
import { createGatewaySocialClient } from "./gateway-social.ts";
import { GatewayTunnel } from "./gateway-tunnel.ts";
import { GatewayTunnelV2, buildHostTransportCapability } from "./transport/gateway-tunnel-v2.ts";
import { HostP2PCoordinator } from "./transport/p2p-coordinator.ts";
import type { HostPeerFactory } from "./transport/p2p-peer.ts";
import { deleteGatewayHostIdentity, loadGatewayHostIdentity, saveGatewayHostIdentity } from "./gateway-host-identity.ts";
import { createDmAssistant } from "./dm-assistant.ts";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Provider } from "@hl/ai";
import { setGuardRewriteRules, synthesizeStream, transcribeAudio, type GuardRewriteRules } from "@hl/ai";
import { createBrowserRuntime, encodeLiveFrameBinary, normalizeLiveConfig } from "@hl/harness";
import { remoteFsFromResolver, getRemoteConnections } from "@hl/harness";
import type { AppConfig, BrowserControl, BrowserRuntime } from "@hl/harness";
import type { AuthService } from "./auth.ts";
import { loadOrCreateInstanceId } from "./instance-id.ts";
import { NodeRegistry } from "./node-registry.ts";
import { NodeDeployer } from "./node-deployer.ts";
import { handleVoiceCallUpgrade } from "./voice/call-ws.ts";
import { RemoteBotTemplateStore } from "./remote-bot-template-store.ts";
import { BotTemplateStore } from "./bot-template-store.ts";
import { buildArchive, previewArchive, importArchive, type ImportDeps as TemplateImportDeps } from "./template-archive.ts";
import { AccountAuthService } from "./account-auth.ts";
import { canAccessBot, canReceiveHostEvent } from "./visibility.ts";
import { BotRegistry, DEFAULT_BOT_ID } from "@hl/domain-bots";
import { createHeadlessBrowserControl } from "./browser-runtime-headless.ts";
import { MemoryStore } from "@hl/domain-memory";
import { KnowledgeStore } from "@hl/domain-memory";
import { SkillLibrary } from "@hl/domain-bots";
import { ConnectorLibrary } from "@hl/domain-bots";
import { McpServerStore } from "@hl/domain-bots";
import { BotManager, HttpError, MAX_UPLOAD_BYTES } from "./manager.ts";
import { PluginService } from "./plugins/service.ts";
import type { PluginSupervisorOptions } from "./plugins/supervisor.ts";
import { builtinPluginDescriptors } from "./plugins/builtin.ts";
import { extractWorkspaceText } from "@hl/domain-bots";
import type {
  ApiErrorBody,
  User,
  Principal,
  CodeAgentProvider,
  CodeAgentProviderView,
  ComputerInputEvent,
  ComputerLiveClientMessage,
  ComputerLiveServerMessage,
  HostEvent,
  ServerEvent,
  UpdateStatusView,
} from "@hl/contracts";
import { isGlobalAdminUser, MATTER_STATUSES } from "@hl/contracts";
import { SettingsStore } from "@hl/domain-bots";
import { ConversationStore, HostLock, InboxStore } from "@hl/domain-bots";
import { SessionStateStore } from "@hl/domain-bots";
import { FactStore } from "@hl/domain-memory";
import { EpisodeStore } from "@hl/domain-memory";
import { ConsolidationStore } from "@hl/domain-memory";
import { nextRunAfter, ScheduledTaskStore } from "@hl/domain-automation";
import { WorkflowStore } from "@hl/domain-automation";
import { FactProposalStore } from "@hl/domain-memory";
import { CredentialVault } from "@hl/domain-security";
import { applyPendingRestore, createBackup, stageRestore, type BackupRoots } from "@hl/domain-observability";
import { PushService, type PushPayload, type RawPushSubscription } from "./push.ts";
import { BrowserSiteAccountStore } from "./browser-site-accounts.ts";
import { RoomManager } from "./rooms/room-manager.ts";
import { SharedRoomExecutor } from "./rooms/shared-room-executor.ts";

const DEFAULT_PORT = 8787;

function isLoopbackAddress(address: string | undefined): boolean {
  const value = (address ?? "").replace(/^::ffff:/i, "").toLowerCase();
  return value === "127.0.0.1" || value === "::1" || value === "localhost";
}

export interface WebServerOptions {
  config: AppConfig;
  provider: Provider;
  allowBash?: boolean;
  /** 默认关闭 destructive 工具审批；仅显式传 true 时启用 */
  requireToolApproval?: boolean;
  /** 桌面端注入的浏览器控制入口；Web 端没有该能力 */
  browserControl?: BrowserControl;
  /** Agent-first 浏览器运行时；提供时优先于 browserControl */
  browserRuntime?: BrowserRuntime;
  /** 桌面端键鼠注入入口；Web 端没有该能力 */
  computerInputControl?: import("@hl/harness").ComputerInputControl;
  /** 对外展示的应用版本；桌面端传 app.getVersion() */
  version?: string;
  /** 桌面端注入的自动更新实现；Web 版不提供时接口返回 unsupported */
  updater?: {
    check: () => Promise<UpdateStatusView>;
    download: () => Promise<{ started: boolean; message?: string }>;
  };
  /** 桌面端注入的应用重启回调；Web 版不提供时 /api/relaunch 返回 501 */
  relaunch?: () => void;
  /** 配置与数据根目录：桌面端注入后可在设置页修改，需重启生效 */
  home?: {
    current: string;
    defaultPath: string;
    set: (path: string) => Promise<void>;
  };
  dataDir?: string;
  /** 测试可注入：SSH 部署器（缺省用真实 harness 依赖创建） */
  nodeDeployer?: NodeDeployer;
  // Bot 注册表目录（~/.hl/bots）；测试可覆盖
  botsDir?: string;
  // 技能库目录（~/.hl/skills）；测试可覆盖
  skillsDir?: string;
  // 技能本地扫描目录；测试可覆盖（空数组表示不扫默认目录）
  skillLocalDirs?: string[];
  /** 测试可注入：宿主是否可用 WSL（默认探测 wsl.exe） */
  skillsWslSupported?: () => boolean;
  /** 测试可注入执行手探测快照；省略时启动时真实探测本机安装状态 */
  codeAgentViews?: CodeAgentProviderView[];
  // 可导入的其它 MCP 客户端配置；测试可覆盖
  mcpImportPaths?: Array<string | { path: string; label?: string }>;
  port?: number;
  host?: string;
  publicUrl?: string;
  staticDir?: string;
  /** 出站连接 Gateway：登录账号/好友/私聊/主机隧道（也支持 HL_GATEWAY_* 环境变量） */
  gateway?: GatewayLinkOptions;
  /** Host 侧 WebRTC Peer 工厂；配合 HL_HOST_P2P_ENABLED=1 启用 P2P 直连（否则仅 Relay） */
  p2pPeerFactory?: HostPeerFactory;
  /** 同源 /gateway-api 代理目标；缺省取 gateway.url 或 HL_GATEWAY_URL */
  gatewayUrl?: string;
  logger?: (event: Record<string, unknown>) => void;
  /** 启动时自动拉起已信任启用的 Windows 通知助手 */
  autoStartBridge?: boolean;
  /** 插件 Supervisor 选项覆盖（测试/桌面端可调空闲停止与租约 TTL） */
  pluginSupervisorOptions?: Partial<PluginSupervisorOptions>;
}

export interface RunningWebServer {
  port: number;
  url: string;
  /** 宿主管理器；测试可调用 runSchedulerTick 等确定性接口 */
  manager: BotManager;
  /** 出站 Gateway 连接（配置了 gateway 或 HL_GATEWAY_* / 自动绑定后存在） */
  gatewayLink?: GatewayLink;
  /** 出站 HTTP 隧道（2026 用户入口经 Gateway 转发到本机 Host） */
  gatewayTunnel?: GatewayTunnel | GatewayTunnelV2;
  /** Host 侧 P2P 协调器（仅当网关已配置、开关开启且提供 peer factory 时存在） */
  p2pCoordinator?: HostP2PCoordinator;
  close: () => Promise<void>;
}

function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.family === "IPv4" && !info.internal) out.push(info.address);
    }
  }
  return out;
}

/**
 * 读取内容网关改写规则：默认 <dataDir>/guard-rewrite.json，可用
 * HL_GUARD_REWRITE_CONFIG 指定其他路径。动作词/目标词都可在文件里追加，
 * 不需要改代码；文件缺失或格式错误时使用内置默认规则。
 */
async function applyGuardRewriteConfig(
  dataDir: string,
  logger?: (event: Record<string, unknown>) => void,
): Promise<void> {
  const file = process.env.HL_GUARD_REWRITE_CONFIG ?? path.join(dataDir, "guard-rewrite.json");
  try {
    const raw = await readFile(file, "utf8");
    setGuardRewriteRules(JSON.parse(raw) as Partial<GuardRewriteRules>);
  } catch (error) {
    setGuardRewriteRules();
    // 文件不存在属正常情况；存在但解析失败才需要提示
    if (error instanceof SyntaxError) {
      logger?.({ event: "guard-rewrite.config.error", file, error: error.message });
    }
  }
}

export async function startWebServer(options: WebServerOptions): Promise<RunningWebServer> {
  const home = options.config.home ?? path.join(os.homedir(), ".hl");
  const dataDir = options.dataDir ?? path.join(home, "web");
  const instanceId = await loadOrCreateInstanceId(dataDir);
  const botsDir = options.botsDir ?? path.join(home, "bots");
  const skillsDir = options.skillsDir ?? path.join(home, "skills");
  await applyPendingRestore({ dataDir, botsDir, skillsDir });
  // 放在 restore 之后：备份恢复可能一并替换 dataDir 里的规则文件
  await applyGuardRewriteConfig(dataDir, options.logger);
  const host = options.host ?? "127.0.0.1";
  const lanIps = host === "127.0.0.1" || host === "localhost" || host === "::1"
    ? []
    : host === "0.0.0.0" || host === "::"
      ? lanAddresses()
      : [host];
  // 旧的本地账号/密码/Session/bootstrap 认证已移除：
  // - 配置 Gateway 时只接受 Gateway 会话；
  // - 未配置 Gateway 时仅允许本机 loopback 设备访问并自动作为本机 owner。
  const gatewayBaseUrl =
    options.gatewayUrl?.trim() ||
    options.gateway?.url?.trim() ||
    process.env.HL_GATEWAY_URL?.trim() ||
    undefined;
  const gatewayAuthEnabled = Boolean(gatewayBaseUrl);
  const transportV2Env = (process.env.HL_HOST_TRANSPORT_V2 ?? "").trim().toLowerCase();
  // 默认开启 transport v2；仅显式关闭（环境变量 0/false/off/v1 或 gateway.transportVersion=1）时停用。
  const hostTransportV2Enabled =
    options.gateway?.transportVersion !== 1 &&
    !["0", "false", "off", "no", "v1"].includes(transportV2Env);
  const hostP2pEnv = (process.env.HL_HOST_P2P_ENABLED ?? process.env.HL_HOST_P2P ?? "")
    .trim()
    .toLowerCase();
  // 默认开启 P2P；最终是否生效还受全局设置 runtime.p2pEnabled 控制。
  const hostP2PEnabled = !["0", "false", "off", "no"].includes(hostP2pEnv);
  let gatewayHostMeta: { ownerUserId?: string; desktopControlUserId?: string; memberUserIds?: string[] } | null = null;
  const auth = new AccountAuthService({
    ...(gatewayBaseUrl ? { gatewayUrl: gatewayBaseUrl } : {}),
    allowedHosts: [
      ...lanIps,
      ...(gatewayBaseUrl ? [gatewayBaseUrl] : []),
      ...(options.publicUrl ? [options.publicUrl] : []),
    ],
    publicUrl: options.publicUrl,
    secure: () => (options.publicUrl ?? "").startsWith("https://"),
    hostOwnerUserId: () => gatewayHostMeta?.ownerUserId,
  });
  await auth.init();

  // ---- Gateway 身份/主机元数据（提前加载，供桌面控制权限校验与 Bot 运行时使用） ----
  const explicitHostId = options.gateway?.hostId?.trim() || process.env.HL_GATEWAY_HOST_ID?.trim();
  const explicitHostSecret = options.gateway?.hostSecret?.trim() || process.env.HL_GATEWAY_HOST_SECRET?.trim();
  // 优先读取本机已保存的身份：它会在自动绑定/密码重置轮换 secret 后更新；
  // 环境变量/desktop.json 里的旧 secret 只能作为没有身份文件时的初始值。
  const savedHostIdentity = await loadGatewayHostIdentity(dataDir);
  let hostIdentity: { id: string; secret: string } | null =
    savedHostIdentity ??
    (explicitHostId && explicitHostSecret
      ? { id: explicitHostId, secret: explicitHostSecret }
      : null);
  /** Host 凭证被 Gateway 吊销（如一账户密码重置）后需重新登录领取新 secret */
  let gatewayHostRejected = false;
  let gatewayHostMetaFetchedAt = 0;
  let gatewayHostMetaInflight: Promise<void> | null = null;
  let managerRef: BotManager | null = null;
  const applyGatewayHostMeta = (raw: Record<string, unknown>): void => {
    const ownerUserId = typeof raw.ownerUserId === "string" ? raw.ownerUserId : undefined;
    const desktopControlUserId = typeof raw.desktopControlUserId === "string" ? raw.desktopControlUserId : undefined;
    if (!desktopControlUserId) return;
    const memberUserIds = Array.isArray(raw.memberUserIds)
      ? raw.memberUserIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : undefined;
    const changed = gatewayHostMeta?.desktopControlUserId !== desktopControlUserId;
    gatewayHostMeta = {
      ...(ownerUserId ? { ownerUserId } : {}),
      desktopControlUserId,
      ...(memberUserIds ? { memberUserIds } : {}),
    };
    gatewayHostMetaFetchedAt = Date.now();
    if (changed) {
      try { managerRef?.refreshDesktopControl(); } catch { /* ignore */ }
    }
  };
  const refreshGatewayHostMeta = async (force = false): Promise<void> => {
    if (!gatewayAuthEnabled || !gatewayBaseUrl || !hostIdentity || gatewayHostRejected) return;
    if (!force && gatewayHostMeta && Date.now() - gatewayHostMetaFetchedAt < 30_000) return;
    if (gatewayHostMetaInflight) return gatewayHostMetaInflight;
    const creds = hostIdentity;
    gatewayHostMetaInflight = (async () => {
      try {
        const res = await fetch(gatewayBaseUrl.replace(/\/+$/, "") + "/api/host/self", {
          method: "GET",
          headers: { "x-host-id": creds.id, "x-host-secret": creds.secret },
          signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) return;
        const payload = (await res.json().catch(() => null)) as { host?: Record<string, unknown> } | null;
        if (payload?.host) applyGatewayHostMeta(payload.host);
      } catch {
        // Gateway 不可达时保留已有缓存；无缓存则桌面控制按 fail-closed 处理
      } finally {
        gatewayHostMetaInflight = null;
      }
    })();
    await gatewayHostMetaInflight;
  };
  await refreshGatewayHostMeta().catch(() => undefined);

  const isDesktopControlUser = (userId: string | undefined): boolean => {
    if (!gatewayAuthEnabled) return true;
    if (!userId || !gatewayHostMeta?.desktopControlUserId) return false;
    return userId === gatewayHostMeta.desktopControlUserId;
  };
  const desktopControlAllowedForOwner = (ownerUserId?: string): boolean => {
    if (!gatewayAuthEnabled) return true;
    if (!gatewayHostMeta?.desktopControlUserId) return false;
    // 旧数据没有 ownerUserId 时归属 owner 角色；默认 owner 与 desktopControl 一致才允许
    if (!ownerUserId) return gatewayHostMeta.ownerUserId === gatewayHostMeta.desktopControlUserId;
    return ownerUserId === gatewayHostMeta.desktopControlUserId;
  };
  /** MCP 配置是 Host 级资源：Gateway 模式下仅 Host owner 名下的 Bot 可用（本地模式全放行） */
  const mcpConfigAllowedForOwner = (ownerUserId?: string): boolean => {
    if (!gatewayAuthEnabled) return true;
    if (!gatewayHostMeta?.ownerUserId) return false;
    if (!ownerUserId || ownerUserId === "__owner__") return true;
    return ownerUserId === gatewayHostMeta.ownerUserId;
  };
  const canUseDesktopControl = async (principal: Principal | null): Promise<boolean> => {
    if (!gatewayAuthEnabled) return true;
    if (!principal) return false;
    if (principal.kind === "anonymous") return true;
    if (principal.kind !== "user" || !principal.userId) return false;
    await refreshGatewayHostMeta().catch(() => undefined);
    return isDesktopControlUser(principal.userId);
  };
  const isHostOwnerPrincipal = async (principal: Principal | null): Promise<boolean> => {
    if (!gatewayAuthEnabled) return true;
    if (!principal || principal.kind !== "user" || !principal.userId) return false;
    await refreshGatewayHostMeta().catch(() => undefined);
    return Boolean(gatewayHostMeta?.ownerUserId && principal.userId === gatewayHostMeta.ownerUserId);
  };
  /** 账号模式下只允许这台 Host 的成员（owner + 受邀成员）访问；本机 loopback 登录同样受限 */
  const isHostMember = async (userId: string): Promise<boolean> => {
    if (!gatewayAuthEnabled) return true;
    await refreshGatewayHostMeta().catch(() => undefined);
    const members = gatewayHostMeta?.memberUserIds;
    if (members && members.includes(userId)) return true;
    // 缓存里没有时强制刷新一次，及时感知刚被邀请的成员
    await refreshGatewayHostMeta(true).catch(() => undefined);
    const fresh = gatewayHostMeta?.memberUserIds;
    if (fresh && fresh.length > 0) return fresh.includes(userId);
    // 旧版 Gateway 未返回成员列表时只允许绑定的 owner
    return Boolean(gatewayHostMeta?.ownerUserId && gatewayHostMeta.ownerUserId === userId);
  };
  const nodeRegistry = new NodeRegistry(dataDir);
  await nodeRegistry.load();
  const remoteBotTemplates = new RemoteBotTemplateStore(dataDir);
  await remoteBotTemplates.load();
  const botTemplates = new BotTemplateStore(dataDir);
  await botTemplates.load();
  const nodeDeployer = options.nodeDeployer ?? new NodeDeployer({
    resolve: (id) => manager.remoteRegistry().resolve(id),
    exec: async (config, command, cwd) => {
      const { getRemoteConnections } = await import("@hl/harness");
      const r = await getRemoteConnections().exec(config, command, cwd ? { cwd } : {});
      return { code: r.code, stdout: r.stdout, stderr: r.stderr };
    },
    fs: (config) => remoteFsFromResolver(async () => config),
    home: async (config) => {
      const { getRemoteConnections } = await import("@hl/harness");
      return await getRemoteConnections().home(config);
    },
  });
  const store = new ConversationStore(dataDir);
  const settings = new SettingsStore(dataDir);
  // 启动期能力（向量检索/无头浏览器）在创建相关运行时前读取配置；缺省值兼容旧环境变量
  const bootRuntime = await settings.loadRuntime();
  const inbox = new InboxStore(dataDir);
  const registry = new BotRegistry(botsDir);
  const memory = new MemoryStore(registry.root);
  const knowledge = new KnowledgeStore(registry.root, {
    // 设置页开启向量检索才启用（旧环境变量 HL_EMBEDDING_MODEL / HL_EMBEDDING_BASE_URL 作为默认值）
    embedding: bootRuntime.embeddingEnabled
      ? {
          apiKey: bootRuntime.embeddingApiKey || options.config.apiKey,
          baseUrl: bootRuntime.embeddingBaseUrl || options.config.baseUrl,
          model: bootRuntime.embeddingModel || undefined,
        }
      : undefined,
  });
  const skills = new SkillLibrary({
    root: skillsDir,
    localDirs: options.skillLocalDirs,
    // 测试与无 WSL 的部署可关闭，避免去扫发行版目录
    wslSupported: options.skillsWslSupported,
  });
  const mcpServers = new McpServerStore(dataDir);
  const connectors = new ConnectorLibrary({
    dataDir,
    autoStartBridge: options.autoStartBridge === true,
  });
  let pluginService!: PluginService;
  pluginService = new PluginService({
    dataDir,
    logger: options.logger,
    supervisorOptions: options.pluginSupervisorOptions,
    legacyExecutor: async ({ pluginId, tool, args }) => {
      // 安全闸门：插件自身必须已信任且无校验错误，才能借用连接器通道执行。
      // 不能只依赖连接器的 trusted —— 否则未信任插件可声明与已信任连接器相同的 id 绕过信任。
      const plugin = pluginService.get(pluginId);
      if (!plugin || !plugin.trusted || plugin.error) {
        return {
          ok: false,
          content: "plugin is not trusted or failed validation",
          error: { code: "PLUGIN_NOT_TRUSTED", message: "plugin is not trusted", retryable: false },
        };
      }
      const result = await connectors.call({ connectorId: pluginId, tool, input: args });
      return {
        ok: result.ok,
        content: result.content,
        ...(result.meta ? { meta: result.meta } : {}),
        ...(result.error ? { error: result.error } : {}),
      };
    },
    onHostEvent: (event) => managerRef?.emitHostEvent(event),
  });
  pluginService.registerBuiltins(builtinPluginDescriptors());
  const sessionState = new SessionStateStore(registry.root);
  const facts = new FactStore(registry.root);
  const episodes = new EpisodeStore(registry.root);
  const consolidation = new ConsolidationStore(registry.root);
  const scheduledTasks = new ScheduledTaskStore(dataDir);
  const workflows = new WorkflowStore(dataDir);
  const factProposals = new FactProposalStore(dataDir);
  const vault = new CredentialVault(dataDir);
  const lock = new HostLock(dataDir);
  await lock.acquire();

  const headlessBrowser =
    bootRuntime.headlessBrowser && !options.browserRuntime && !options.browserControl
      ? createHeadlessBrowserControl({
          profileDir: bootRuntime.headlessBrowserProfile || undefined,
        })
      : null;
  const browserRuntime =
    options.browserRuntime ?? (headlessBrowser ? createBrowserRuntime(headlessBrowser.control) : undefined);
  const siteAccounts = new BrowserSiteAccountStore(dataDir);

  // 主 Bot 社交工具 → Gateway（主电脑 Host 凭证出站调用；动态读取当前绑定与 owner）
  const gatewaySocialClient = createGatewaySocialClient({
    url: () => options.gateway?.url?.trim() || gatewayBaseUrl,
    credentials: () =>
      hostIdentity ? { hostId: hostIdentity.id, hostSecret: hostIdentity.secret } : null,
    ownerUserId: () => gatewayHostMeta?.ownerUserId,
    logger: options.gateway?.logger ?? options.logger,
  });
  let manager: BotManager;
  let rooms!: RoomManager;
  try {
    manager = new BotManager({
      config: options.config,
      provider: options.provider,
      allowBash: options.allowBash ?? true,
      requireToolApproval: options.requireToolApproval === true,
      browserControl: options.browserControl,
      browserRuntime,
      computerInputControl: options.computerInputControl,
      desktopControlAllowed: desktopControlAllowedForOwner,
      mcpConfigAllowed: mcpConfigAllowedForOwner,
      store,
      settings,
      registry,
      memory,
      knowledge,
      skills,
      mcpServers,
      connectors,
      plugins: pluginService,
      mcpImportPaths: options.mcpImportPaths,
      codeAgentViews: options.codeAgentViews,
      inbox,
      sessionState,
      facts,
      episodes,
      consolidation,
      scheduledTasks,
      workflows,
      factProposals,
      vault,
      gatewaySocial: gatewaySocialClient,
      epoch: "epoch-" + Date.now(),
      logger: options.logger,
    });
    managerRef = manager;
    await manager.init();
    rooms = new RoomManager({ manager, dataDir, logger: options.logger });
    await rooms.init();
    manager.setRoomReader((botId, args) => rooms.readRoomForBot(botId, args));
  } catch (error) {
    await lock.release();
    throw error;
  }


  // 阶段 2b：装配节点执行器。AgentRuntime 留在控制面，工具/FS 路由到节点 Bot 子进程。
  const resolveNodeBaseUrl = async (nodeId: string): Promise<string | undefined> => {
    const deployment = nodeRegistry.getDeployment(nodeId);
    if (!deployment.endpoint) return undefined;
    if (!deployment.connectionId) return deployment.endpoint;
    const config = await manager.remoteRegistry().resolve(deployment.connectionId).catch(() => undefined);
    if (!config) return deployment.endpoint;
    try {
      const url = new URL(deployment.endpoint);
      const tunnel = await getRemoteConnections().forward(config, Number(url.port) || 18789);
      return "http://127.0.0.1:" + tunnel.port;
    } catch {
      return deployment.endpoint;
    }
  };
  const refreshNodeBots = async () => {
    const entries: Array<{ botId: string; workspace: string }> = [];
    for (const def of await registry.list()) {
      const nodeId = def.deployment?.ownerNodeId;
      if (!nodeId) continue;
      const child = nodeRegistry.listBots(nodeId).find((b) => b.botId === def.id);
      entries.push({ botId: def.id, workspace: child?.workspace || def.deployment?.workspace || "/workspace" });
    }
    manager.syncNodeBots(entries);
  };
  manager.setNodeExecutorFactory(async (botId) => {
    const nodeId = await manager.getBotDeployment(botId);
    if (!nodeId) return null;
    const dep = nodeRegistry.getDeployment(nodeId);
    if (!dep.endpoint && !dep.invokeCredential) return null;
    const view = await manager.getBotDeploymentView(botId);
    const workspace = nodeRegistry.listBots(nodeId).find((b) => b.botId === botId)?.workspace || view.workspace || "/workspace";
    return {
      resolveBaseUrl: () => resolveNodeBaseUrl(nodeId),
      credential: dep.invokeCredential ?? "",
      botId,
      workspace,
      logger: options.logger,
    };
  });
  void refreshNodeBots();

  // Web Push：PWA 锁屏/后台通知；只发通用文案，不含对话、命令或文件路径。
  const push = new PushService({ dataDir, logger: options.logger });
  await push.init();
  const pushSeen = new Set<string>();
  const pushSeenOrder: string[] = [];
  const pushOnce = (key: string): boolean => {
    if (pushSeen.has(key)) return false;
    pushSeen.add(key);
    pushSeenOrder.push(key);
    if (pushSeenOrder.length > 500) {
      const oldest = pushSeenOrder.shift();
      if (oldest) pushSeen.delete(oldest);
    }
    return true;
  };
  const pushRecipientsFor = async (botId: string): Promise<string[]> => {
    const owner = await manager.getBotOwner(botId);
    if (owner) return [owner];
    // 旧的无 owner Bot 归属 Host owner（Gateway 账号）；本地设备模式无远程推送
    if (!gatewayAuthEnabled) return [];
    await refreshGatewayHostMeta().catch(() => undefined);
    const gatewayOwner = gatewayHostMeta?.ownerUserId;
    return gatewayOwner ? [gatewayOwner] : [];
  };
  const notifyPushUsers = async (userIds: readonly string[], payload: PushPayload): Promise<void> => {
    await push.notifyUsers(userIds, payload).catch(() => undefined);
    if (!gatewayAuthEnabled || !gatewayBaseUrl || !hostIdentity) return;
    const creds = hostIdentity;
    void fetch(gatewayBaseUrl.replace(/\/+$/, "") + "/api/host/notify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-host-id": creds.id,
        "x-host-secret": creds.secret,
      },
      body: JSON.stringify({ userIds, ...payload }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => undefined);
  };
  const unsubscribePushEvents = manager.subscribeHostEvents((event) => {
    if (event.type === "approval.requested") {
      if (!pushOnce("approval:" + event.id)) return;
      void (async () => {
        const recipients = await pushRecipientsFor(event.botId);
        await notifyPushUsers(recipients, {
          title: "hl · 需要审批",
          body: "点击查看并处理",
          url: "/?bot=" + encodeURIComponent(event.botId) + "&approval=" + encodeURIComponent(event.id),
          tag: "approval-" + event.id,
        });
      })().catch(() => undefined);
      return;
    }
    if (event.type === "bot.changed" && event.action === "turn.ended") {
      const botId = event.id;
      void (async () => {
        const snap = await manager.snapshot(botId, 2);
        const turn = [...snap.turns]
          .reverse()
          .find((entry) => entry.status !== "running" && !entry.silent && !entry.internal);
        if (!turn) return;
        if (!pushOnce("turn:" + botId + ":" + turn.id)) return;
        if (turn.status !== "done" && turn.status !== "failed") return;
        const recipients = await pushRecipientsFor(botId);
        await notifyPushUsers(recipients, {
          title: turn.status === "done" ? "hl · 任务完成" : "hl · 任务失败",
          body: turn.status === "done" ? "点击查看结果" : "点击查看详情",
          url: "/?bot=" + encodeURIComponent(botId) + "&turn=" + encodeURIComponent(turn.id),
          tag: "turn-" + turn.id,
        });
      })().catch((error) => {
        options.logger?.({
          channel: "push",
          event: "push.turn_failed",
          botId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  });

  // 每日简报调度：按 owner 的本地简报时间与安静时段，一天一次幂等；有内容才发送/缓存。
  const parseHm = (value: string, fallback: [number, number]): [number, number] => {
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value ?? "");
    return match ? [Number(match[1]), Number(match[2])] : fallback;
  };
  const localDateKeyOf = (date: Date): string =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const digestDueAt = (settings: { digestTime: string; quietStart: string; quietEnd: string }, now: Date): Date => {
    const [dh, dm] = parseHm(settings.digestTime, [9, 0]);
    const due = new Date(now);
    due.setHours(dh, dm, 0, 0);
    const [sh, sm] = parseHm(settings.quietStart, [22, 0]);
    const [eh, em] = parseHm(settings.quietEnd, [8, 0]);
    const quietStart = sh * 60 + sm;
    const quietEnd = eh * 60 + em;
    const inQuiet = (time: Date): boolean => {
      const minutes = time.getHours() * 60 + time.getMinutes();
      if (quietStart === quietEnd) return false;
      return quietStart < quietEnd
        ? minutes >= quietStart && minutes < quietEnd
        : minutes >= quietStart || minutes < quietEnd;
    };
    if (inQuiet(due)) {
      const shifted = new Date(due);
      shifted.setHours(eh, em, 0, 0);
      if (shifted.getTime() <= due.getTime()) shifted.setDate(shifted.getDate() + 1);
      due.setTime(shifted.getTime());
    }
    return due;
  };
  const digestSending = new Set<string>();
  const runDigestSchedulerTick = async (): Promise<void> => {
    try {
      const owners = await manager.digestOwners();
      const now = new Date();
      const today = localDateKeyOf(now);
      for (const { ownerKey, botIds } of owners) {
        if (digestSending.has(ownerKey)) continue;
        if (botIds.length === 0) continue;
        const state = manager.digestState(ownerKey);
        if (state.lastSentDate === today) continue;
        const due = digestDueAt(state, now);
        if (now.getTime() < due.getTime()) continue;
        digestSending.add(ownerKey);
        try {
          const view = await manager.todayView(botIds, ownerKey);
          const hasContent =
            view.counts.needsYou + view.counts.following + view.counts.suggestions + view.counts.unreadNotices > 0 ||
            view.digest.completedToday > 0;
          // 没有内容时不发送、不缓存、不标记已发送；当天稍后出现事项时再补发一次简报。
          if (!hasContent) continue;
          let summary = view.digest.summary?.trim() || "今日没有新的待处理事项。";
          let narrativeUsed = false;
          if (state.narrative) {
            const narrative = await manager.generateDigestNarrative(view).catch(() => undefined);
            if (narrative) {
              summary = narrative;
              narrativeUsed = true;
            }
          }
          await manager.markDigestSent(ownerKey, today, summary, narrativeUsed);
          const recipients = ownerKey === "owner" ? ["owner"] : [ownerKey];
          await notifyPushUsers(recipients, {
            title: "今日简报",
            body: summary.slice(0, 160),
            url: "/?p=today",
            tag: "digest-" + today,
          });
          options.logger?.({ event: "digest.sent", ownerKey, narrative: narrativeUsed });
        } finally {
          digestSending.delete(ownerKey);
        }
      }
    } catch (error) {
      options.logger?.({
        event: "digest.tick_failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  let digestTimer: NodeJS.Timeout | null = setInterval(() => {
    void runDigestSchedulerTick();
  }, 60_000);
  digestTimer.unref?.();
  void runDigestSchedulerTick();

  const staticDir =
    options.staticDir ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../apps/web/dist");

  let actualPort = options.port ?? DEFAULT_PORT;

  const server = http.createServer((req, res) => {
    void handleRequest(req, res, {
      auth,
      instanceId,
      nodeRegistry,
      nodeDeployer,
      remoteBotTemplates,
      botTemplates,
      skills,
      mcpServers,
      connectors,
      manager,
      rooms,
      push,
      staticDir,
      publicUrl: options.publicUrl,
      backupRoots: { dataDir, botsDir, skillsDir },
      gatewayUrl: gatewayBaseUrl,
      canUseDesktopControl,
      desktopControlInfo: () =>
        gatewayHostMeta?.desktopControlUserId
          ? { desktopControlUserId: gatewayHostMeta.desktopControlUserId }
          : {},
      isHostOwner: isHostOwnerPrincipal,
      isHostMember,
      desktopGatewayStatus: () => desktopGatewayStatus(),
      gatewayHostId: () => hostIdentity?.id ?? savedHostIdentity?.id ?? null,
      unbindGatewayHost: (cookieHeader) => unbindGatewayHost(cookieHeader),
      browserRuntime,
      siteAccounts,
      version: options.version ?? process.env.HL_VERSION ?? "0.0.0",
      updater: options.updater,
      relaunch: options.relaunch,
      home: options.home,
      logger: options.logger,
      refreshNodeBots,
    }).catch((error) => {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      sendError(res, error);
    });
  });
  // 浏览器会复用 keep-alive 连接；把服务端超时设得比客户端更长，避免
  // 连接恰好被服务端回收时请求直接失败（表现就是 Failed to fetch）。
  server.keepAliveTimeout = 72_000;
  server.headersTimeout = 75_000;

  // 交互式终端 / 实时桌面 WebSocket：同源 upgrade，复用 cookie + origin 认证
  const shellWss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  const computerLiveWss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  const voiceCallWss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    let pathname = "";
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      socket.destroy();
      return;
    }
    void (async () => {
      if (!auth.gatewayMode && !isLoopbackAddress(req.socket.remoteAddress)) {
        try {
          socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        } catch { /* ignore */ }
        socket.destroy();
        return;
      }
      // Gateway 账号模式：WebSocket 握手前同样先异步校验会话
      await auth.prepare?.(req.headers.cookie).catch(() => undefined);
      const principal = auth.authenticate(req.headers.cookie);
      const desktopAllowed = await canUseDesktopControl(principal).catch(() => false);
      if (!desktopAllowed) {
        try {
          socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        } catch { /* ignore */ }
        socket.destroy();
        return;
      }
      if (pathname === "/api/computer/live/ws") {
        await handleComputerLiveUpgrade(req, socket, head, computerLiveWss, auth, manager);
        return;
      }
      if (pathname === "/api/voice/call/ws") {
        await handleVoiceCallUpgrade(req, socket, head, voiceCallWss, auth, manager);
        return;
      }
      await handleShellUpgrade(req, socket, head, shellWss, auth, manager);
    })().catch(() => {
      try { socket.destroy(); } catch { /* ignore */ }
    });
  });

  const port = options.port ?? DEFAULT_PORT;
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      resolve();
    });
  }).catch(async (error) => {
    await lock.release();
    throw error;
  });

  const address = server.address();
  actualPort = typeof address === "object" && address ? address.port : port;
  const url = "http://" + host + ":" + actualPort;
  if (options.autoStartBridge === true) {
    // 0.0.0.0 不是可连接的目标地址，绑定通配地址时用第一张网卡地址。
    const bridgeUrl =
      options.publicUrl ??
      (host === "0.0.0.0" || host === "::"
        ? "http://" + (lanIps[0] ?? "127.0.0.1") + ":" + actualPort
        : url);
    void connectors.startBridgeHelper(bridgeUrl).catch(() => undefined);
  }

  // ---- Gateway 出站运行时：事件链接 / 心跳 / HTTP 隧道 / 自动绑定 ----
  /** 按 Gateway 账号解析该用户在 Host 上的主 Bot；旧数据 ownerless main 归 Host owner */
  const resolveMainBotIdForOwner = async (ownerUserId?: string): Promise<string> => {
    const bots = await registry.list();
    const active = bots.filter((bot) => bot.status !== "retired");
    if (ownerUserId) {
      const expected = "main-" + ownerUserId.replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase();
      const owned = active.filter((bot) => bot.ownerUserId === ownerUserId);
      const ownedMain =
        owned.find((bot) => bot.id === expected) ??
        owned.find((bot) => bot.id === "main" || bot.id.startsWith("main-") || bot.alias === "main");
      if (ownedMain) return ownedMain.id;
      await refreshGatewayHostMeta().catch(() => undefined);
      if (gatewayHostMeta?.ownerUserId === ownerUserId) {
        const legacyMain = active.find(
          (bot) => !bot.ownerUserId && (bot.id === "main" || bot.id.startsWith("main-") || bot.alias === "main"),
        );
        if (legacyMain) return legacyMain.id;
      }
      // 用户还没打开过 Bot 界面：为其创建专属主 Bot（幂等）
      const existing = bots.find((bot) => bot.id === expected);
      if (existing) return existing.id;
      try {
        await manager.createBot({ id: expected, name: "hl", alias: "main", ownerUserId });
        return expected;
      } catch {
        const retry = await registry.get(expected).catch(() => null);
        if (retry) return retry.id;
      }
      if (owned[0]) return owned[0].id;
    }
    const legacy = active.find((bot) => bot.id === "main" && !bot.ownerUserId)
      ?? active.find((bot) => bot.id === "main")
      ?? active.find((bot) => bot.alias === "main")
      ?? active[0];
    return legacy?.id ?? "main";
  };

  let activeGatewayLink: GatewayLink | undefined;
  let activeLegacyTunnel: GatewayTunnel | undefined;
  let activeTunnelV2: GatewayTunnelV2 | undefined;
  let activeP2PCoordinator: HostP2PCoordinator | undefined;
  let bindingPromise: Promise<void> | null = null;

  const stopActiveTunnel = (): void => {
    activeLegacyTunnel?.stop();
    activeTunnelV2?.stop();
    activeTunnelV2 = undefined;
  };

  const stopP2PCoordinator = (): void => {
    const coordinator = activeP2PCoordinator;
    activeP2PCoordinator = undefined;
    coordinator?.close();
  };

  const handleGatewayHostRejected = (): void => {
    if (gatewayHostRejected) return;
    gatewayHostRejected = true;
    options.logger?.({
      event: "gateway.host.auth_rejected",
      hostId: hostIdentity?.id ?? null,
      reason: "host credentials revoked; require re-login",
    });
    activeGatewayLink?.stop();
    stopActiveTunnel();
    stopP2PCoordinator();
  };

  const startGatewayRuntime = (): void => {
    const runtimeUrl = options.gateway?.url?.trim() || gatewayBaseUrl;
    if (!runtimeUrl || !hostIdentity) return;
    const identity = hostIdentity;
    gatewayHostRejected = false;
    activeGatewayLink?.stop();
    stopActiveTunnel();
    stopP2PCoordinator();
    activeLegacyTunnel = undefined;
    const dmAssistant = createDmAssistant({
      url: runtimeUrl,
      hostId: hostIdentity.id,
      hostSecret: hostIdentity.secret,
      provider: options.provider,
      model: options.config.model || "default",
      getBotId: (ownerUserId) => resolveMainBotIdForOwner(ownerUserId),
      recordUsage: (input) =>
        manager.recordUsage({ ...input, source: "turn" }),
      logger: options.gateway?.logger ?? options.logger,
    });
    const sharedRooms = new SharedRoomExecutor({
      url: runtimeUrl,
      hostId: hostIdentity.id,
      hostSecret: hostIdentity.secret,
      manager,
      dataDir,
      logger: options.gateway?.logger ?? options.logger,
    });
    if (options.p2pPeerFactory && hostP2PEnabled && manager.runtimeSettings.p2pEnabled !== false) {
      activeP2PCoordinator = new HostP2PCoordinator({
        gatewayUrl: runtimeUrl,
        hostId: hostIdentity.id,
        hostSecret: hostIdentity.secret,
        localPort: actualPort,
        peerFactory: options.p2pPeerFactory,
        ...(options.gateway?.fetchImpl ? { fetchImpl: options.gateway.fetchImpl } : {}),
        logger: options.gateway?.logger ?? options.logger,
        onState: (state) => {
          (options.gateway?.logger ?? options.logger)?.({
            event: "host.p2p.state",
            hostId: identity.id,
            ...state,
          });
        },
      });
    }
    activeGatewayLink = new GatewayLink({
      ...(options.gateway ?? {}),
      url: runtimeUrl,
      hostId: hostIdentity.id,
      hostSecret: hostIdentity.secret,
      logger: options.gateway?.logger ?? options.logger,
      onEvent: (event) => {
        options.gateway?.onEvent?.(event);
        dmAssistant(event);
        sharedRooms.handle(event);
        const coordinator = activeP2PCoordinator;
        if (
          coordinator &&
          (event.type === "p2p.session" ||
            event.type === "p2p.signal" ||
            event.type === "p2p.session.state")
        ) {
          void coordinator.handleHostEvent(event).catch((error: unknown) => {
            options.logger?.({
              event: "host.p2p.handler_error",
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }
      },
      onHostInfo: (host) => applyGatewayHostMeta(host),
      onAuthRejected: () => handleGatewayHostRejected(),
      heartbeatBody:
        options.gateway?.heartbeatBody ??
        (async () => {
          const ownerUserId = gatewayHostMeta?.ownerUserId ?? savedHostIdentity?.ownerUserId;
          const summaries = manager.botSummaries();
          const owners = new Map<string, string | undefined>();
          for (const bot of summaries) {
            owners.set(bot.id, await manager.getBotOwner(bot.id).catch(() => undefined));
          }
          // 与 /api/bots 保持一致：给 Host owner 的主 Bot 打 primary，已有专属主 Bot 时不再上报无主旧 main（避免 Gateway 出现两个 hl）
          const expected = ownerUserId
            ? "main-" + ownerUserId.replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase()
            : undefined;
          const ownedMain = ownerUserId
            ? summaries.find((bot) => {
                if (owners.get(bot.id) !== ownerUserId) return false;
                return bot.id === expected || bot.id === "main" || bot.id.startsWith("main-") || bot.alias === "main";
              })
            : undefined;
          const legacyMain = summaries.find((bot) => bot.id === "main" && !owners.get(bot.id));
          const primaryId = ownedMain?.id ?? legacyMain?.id ?? expected ?? "main";
          const visible = summaries.filter((bot) => {
            if (!ownerUserId) return true;
            const owner = owners.get(bot.id);
            if (owner === ownerUserId) return true;
            const legacyUnowned = !owner || owner === "__owner__";
            if (!legacyUnowned) return false;
            // 已有专属主 Bot 时隐藏无主旧 main
            return !(ownedMain && bot.id === "main");
          });
          return {
            ...(process.env.HL_GATEWAY_HOST_ENDPOINT?.trim()
              ? { endpoint: process.env.HL_GATEWAY_HOST_ENDPOINT.trim() }
              : {}),
            ...buildHostTransportCapability(hostTransportV2Enabled, Boolean(activeP2PCoordinator)),
            bots: visible.map((bot) => ({
              id: bot.id,
              name: bot.name,
              ...(bot.id === primaryId ? { primary: true } : {}),
              ...(bot.group ? { group: bot.group } : {}),
              ...(bot.phase ? { phase: bot.phase } : {}),
            })),
          };
        }),
    });
    activeGatewayLink.start();
    const tunnelCallbacks = {
      logger: options.logger,
      onAuthRejected: () => handleGatewayHostRejected(),
      onSessionRevoked: (userId: string) => {
        auth.invalidateGatewayUser(userId);
        handleGatewayHostRejected();
      },
    };
    const startLegacyTunnel = (): void => {
      activeLegacyTunnel = new GatewayTunnel({
        url: runtimeUrl,
        hostId: identity.id,
        hostSecret: identity.secret,
        localPort: actualPort,
        ...tunnelCallbacks,
      });
      activeLegacyTunnel.start();
    };
    // 兼容窗口内同时保留 v1 隧道：Gateway 入口的普通 HTTP/SSE 代理仍走 v1，
    // 新版客户端通过 /api/transport/relay?transport=v2 走 v2 多路复用。
    // 待入口 HTTP 全部支持 v2 后可以移除 v1 这半条隧道。
    startLegacyTunnel();
    if (hostTransportV2Enabled) {
      const tunnelV2 = new GatewayTunnelV2({
        url: runtimeUrl,
        hostId: identity.id,
        hostSecret: identity.secret,
        localPort: actualPort,
        ...tunnelCallbacks,
        onUnsupported: (info) => {
          options.logger?.({
            event: "gateway.tunnel.v2.unsupported",
            hostId: identity.id,
            reason:
              info.status !== undefined
                ? `http_${info.status}`
                : info.code !== undefined
                  ? `close_${info.code}`
                  : info.reason,
          });
          if (activeTunnelV2 === tunnelV2) activeTunnelV2 = undefined;
          tunnelV2.stop();
        },
      });
      activeTunnelV2 = tunnelV2;
      tunnelV2.start();
    }
  };

  const ensureHostBinding = async (user: User, cookie: string): Promise<void> => {
    if (!gatewayBaseUrl) return;
    if (hostIdentity && !gatewayHostRejected) {
      // 每次登录校验当前 Host 凭证：密码重置/吊销后即使尚未收到断开通知，也能在此重新领取 secret
      try {
        const check = await fetch(gatewayBaseUrl.replace(/\/+$/, "") + "/api/host/self", {
          method: "GET",
          headers: { "x-host-id": hostIdentity.id, "x-host-secret": hostIdentity.secret },
          signal: AbortSignal.timeout(3000),
        });
        await check.text().catch(() => "");
        if (check.ok) return;
        if (check.status === 401 || check.status === 404) gatewayHostRejected = true;
        else return;
      } catch {
        return;
      }
    }
    if (bindingPromise) return bindingPromise;
    bindingPromise = (async () => {
      try {
        const existingId = hostIdentity?.id;
        const rotating = Boolean(existingId && gatewayHostRejected);
        const res = await fetch(
          gatewayBaseUrl.replace(/\/+$/, "") +
            (rotating
              ? "/api/hosts/" + encodeURIComponent(existingId!) + "/rotate-secret"
              : "/api/hosts"),
          {
            method: "POST",
            headers: { cookie, "content-type": "application/json" },
            body: JSON.stringify(
              rotating
                ? {}
                : {
                    name: os.hostname() || "HL Host",
                    platform: process.platform,
                    ...(options.version ? { version: options.version } : {}),
                  },
            ),
            signal: AbortSignal.timeout(10_000),
          },
        );
        const text = await res.text().catch(() => "");
        let payload: { host?: { id?: string; name?: string }; hostSecret?: string; error?: { message?: string } } | null = null;
        try {
          payload = text ? JSON.parse(text) : null;
        } catch {
          payload = null;
        }
        if (!res.ok || typeof payload?.hostSecret !== "string" || typeof payload?.host?.id !== "string") {
          throw new Error(payload?.error?.message || ("Gateway 绑定 Host 失败: " + res.status));
        }
        const identity = {
          id: payload.host.id,
          secret: payload.hostSecret,
          url: gatewayBaseUrl,
          ownerUserId: user.id,
          name: payload.host.name,
          createdAt: Date.now(),
        };
        await saveGatewayHostIdentity(dataDir, identity);
        hostIdentity = { id: identity.id, secret: identity.secret };
        gatewayHostRejected = false;
        startGatewayRuntime();
        await refreshGatewayHostMeta(true).catch(() => undefined);
        options.logger?.({
          event: rotating ? "gateway.host.rebound" : "gateway.host.bound",
          hostId: identity.id,
          userId: user.id,
        });
      } finally {
        bindingPromise = null;
      }
    })();
    await bindingPromise;
  };

  if (gatewayAuthEnabled) {
    // 每次登录都尝试确保 Host 凭证有效：被密码重置吊销后，这里会用新会话为同一 hostId 轮换 secret
    auth.setGatewayLoginHook((user, context) => ensureHostBinding(user, context.cookie));
  }

  const desktopGatewayStatus = (): Record<string, unknown> => ({
    mode: gatewayAuthEnabled ? "gateway" : "local",
    url: gatewayBaseUrl ?? null,
    bound: Boolean(hostIdentity) && !gatewayHostRejected,
    rejected: gatewayHostRejected,
    hostId: hostIdentity?.id ?? null,
    link: activeGatewayLink?.state ?? "stopped",
    tunnel:
      activeTunnelV2?.state === "connected"
        ? "connected"
        : activeLegacyTunnel?.state ?? activeTunnelV2?.state ?? "stopped",
    ownerUserId: gatewayHostMeta?.ownerUserId ?? null,
    desktopControlUserId: gatewayHostMeta?.desktopControlUserId ?? null,
    identityFile: Boolean(hostIdentity && !explicitHostId),
  });

  const unbindGatewayHost = async (cookieHeader: string | undefined): Promise<void> => {
    if (!gatewayAuthEnabled) throw new HttpError(400, "NOT_GATEWAY_MODE", "未配置 Gateway，无法解绑");
    const principal = auth.authenticate(cookieHeader);
    if (!principal || principal.kind !== "user" || !principal.userId) {
      throw new HttpError(401, "UNAUTHENTICATED", "authentication required");
    }
    await refreshGatewayHostMeta().catch(() => undefined);
    if (!gatewayHostMeta?.ownerUserId || principal.userId !== gatewayHostMeta.ownerUserId) {
      throw new HttpError(403, "FORBIDDEN", "只有主机所有者可以解绑本机");
    }
    const hostId = hostIdentity?.id;
    if (hostId && gatewayBaseUrl) {
      try {
        await fetch(gatewayBaseUrl.replace(/\/+$/, "") + "/api/hosts/" + encodeURIComponent(hostId), {
          method: "DELETE",
          headers: cookieHeader ? { cookie: cookieHeader } : {},
          signal: AbortSignal.timeout(5000),
        });
      } catch {
        // Gateway 不可达时仍清理本地身份，避免本机继续使用旧绑定
      }
    }
    activeGatewayLink?.stop();
    stopActiveTunnel();
    stopP2PCoordinator();
    activeGatewayLink = undefined;
    activeLegacyTunnel = undefined;
    hostIdentity = null;
    gatewayHostRejected = false;
    await deleteGatewayHostIdentity(dataDir);
  };

  startGatewayRuntime();

  const running: RunningWebServer = {
    port: actualPort,
    url,
    manager,
    get gatewayLink() {
      return activeGatewayLink;
    },
    get gatewayTunnel() {
      return activeTunnelV2 ?? activeLegacyTunnel;
    },
    get p2pCoordinator() {
      return activeP2PCoordinator;
    },
    close: async () => {
      activeGatewayLink?.stop();
      stopActiveTunnel();
      stopP2PCoordinator();
      activeLegacyTunnel = undefined;
      if (digestTimer) {
        clearInterval(digestTimer);
        digestTimer = null;
      }
      connectors.stopBridgeHelper();
      unsubscribePushEvents();
      for (const client of shellWss.clients) client.terminate();
      shellWss.close();
      for (const client of computerLiveWss.clients) client.terminate();
      computerLiveWss.close();
      for (const client of voiceCallWss.clients) client.terminate();
      voiceCallWss.close();
      try {
        await rooms.close();
        await manager.close();
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
        await headlessBrowser?.close();
        await lock.release();
      }
    },
  };
  return running;
}

async function routeConnectorBridge(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  ctx: HandlerContext,
): Promise<void> {
  const segments = url.pathname.split("/").filter(Boolean);
  const method = req.method ?? "GET";
  res.setHeader("Cache-Control", "no-store");
  if (segments[4] === "hello" && segments.length === 5 && method === "POST") {
    const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
    const machine = typeof (body as Record<string, unknown>).machine === "string"
      ? String((body as Record<string, unknown>).machine)
      : undefined;
    sendJson(res, 200, ctx.manager.connectorBridgeHello(machine));
    return;
  }
  if (segments[4] === "poll" && segments.length === 5 && method === "POST") {
    const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
    const sessionId = typeof (body as Record<string, unknown>).sessionId === "string"
      ? String((body as Record<string, unknown>).sessionId)
      : "";
    const timeoutMs = typeof (body as Record<string, unknown>).timeoutMs === "number"
      ? Number((body as Record<string, unknown>).timeoutMs)
      : undefined;
    sendJson(res, 200, { messages: await ctx.manager.connectorBridgePoll(sessionId, timeoutMs) });
    return;
  }
  throw new HttpError(404, "NOT_FOUND", "unknown connector bridge route");
}

/**
 * 节点 agent 只监听远端 loopback：控制面经 SSH 隧道访问。
 * 没有 SSH 连接配置时回退到直连 endpoint（兼容旧版部署）。
 */
async function nodeBaseUrl(ctx: HandlerContext, nodeId: string): Promise<string | undefined> {
  const deployment = ctx.nodeRegistry.getDeployment(nodeId);
  if (!deployment.endpoint) return undefined;
  if (!deployment.connectionId) return deployment.endpoint;
  const config = await ctx.manager.remoteRegistry().resolve(deployment.connectionId).catch(() => undefined);
  if (!config) return deployment.endpoint;
  try {
    const url = new URL(deployment.endpoint);
    const tunnel = await getRemoteConnections().forward(config, Number(url.port) || 18789);
    return "http://127.0.0.1:" + tunnel.port;
  } catch {
    return deployment.endpoint;
  }
}

/** 探测 HTTP worker 是否在线；没有 endpoint 的实例一律视为离线（旧长轮询协议已移除）。 */
async function probeNodeOnline(ctx: HandlerContext, instanceId: string): Promise<boolean> {
  const endpoint = await nodeBaseUrl(ctx, instanceId);
  if (!endpoint) return false;
  try {
    const response = await fetch(endpoint + "/health", { signal: AbortSignal.timeout(2000) });
    if (!response.ok) return false;
    const health = await response.json() as { ok?: boolean; instanceId?: string };
    return health.ok === true && health.instanceId === instanceId;
  } catch {
    return false;
  }
}

interface HandlerContext {
  auth: AuthService;
  instanceId: string;
  nodeRegistry: NodeRegistry;
  nodeDeployer: NodeDeployer;
  remoteBotTemplates: RemoteBotTemplateStore;
  botTemplates: BotTemplateStore;
  skills: SkillLibrary;
  mcpServers: McpServerStore;
  connectors: ConnectorLibrary;
  manager: BotManager;
  rooms: RoomManager;
  push: PushService;
  staticDir: string;
  publicUrl?: string;
  backupRoots: BackupRoots;
  /** 同源 /gateway-api 代理目标（可选） */
  gatewayUrl?: string;
  browserRuntime?: BrowserRuntime;
  siteAccounts: BrowserSiteAccountStore;
  version: string;
  updater?: WebServerOptions["updater"];
  relaunch?: () => void;
  home?: WebServerOptions["home"];
  logger?: WebServerOptions["logger"];
  /** 部署/撤回后同步节点 Bot 工作区映射（阶段 2b） */
  refreshNodeBots?: () => Promise<void>;
  /** 当前登录用户是否为本 Host 的唯一桌面控制用户（无 Gateway 独立模式恒为 true） */
  canUseDesktopControl?: (principal: Principal | null) => Promise<boolean>;
  /** 桌面控制归属信息（供 /api/meta 展示） */
  desktopControlInfo?: () => { desktopControlUserId?: string };
  /** 是否为该 Host 所有者（无 Gateway 独立模式恒为 true） */
  isHostOwner?: (principal: Principal | null) => Promise<boolean>;
  /** 账号模式下该 Gateway 账号是否为这台 Host 的成员（owner + 受邀成员） */
  isHostMember?: (userId: string) => Promise<boolean>;
  /** 桌面端 Gateway 连接/绑定状态 */
  desktopGatewayStatus?: () => Record<string, unknown>;
  /** 当前 Host 在 Gateway 注册的 hostId（未绑定/Gateway 模式关闭时为 null） */
  gatewayHostId?: () => string | null;
  /** 解绑当前 Host（删除 Gateway Host 记录、停止隧道与本地身份文件） */
  unbindGatewayHost?: (cookieHeader: string | undefined) => Promise<void>;
}

/** 判断到达 Host 的浏览器请求是否为 HTTPS（直连 TLS 或经 Caddy 等反向代理转发） */
function requestIsHttps(req: http.IncomingMessage): boolean {
  const forwarded = req.headers["x-forwarded-proto"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded) ?? "";
  if (first.split(",")[0]?.trim().toLowerCase() === "https") return true;
  return Boolean((req.socket as { encrypted?: boolean }).encrypted);
}

function proxyGatewayRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  gatewayUrl: string | undefined,
  pathAndQuery: string,
): Promise<void> {
  if (!gatewayUrl) {
    sendJson(res, 503, {
      error: { code: "GATEWAY_NOT_CONFIGURED", message: "未配置 Gateway 地址" },
    });
    return Promise.resolve();
  }
  let target: URL;
  try {
    target = new URL(gatewayUrl);
  } catch {
    sendJson(res, 503, {
      error: { code: "GATEWAY_NOT_CONFIGURED", message: "Gateway 地址无效" },
    });
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const transport = target.protocol === "https:" ? https : http;
    const basePath = target.pathname.replace(/\/$/, "");
    // 同源代理：Gateway 的 CSRF 校验只认它自己的 origin，浏览器侧 Origin（含 Vite 开发态端口）由 Host 校验后在此归一
    const headers: http.OutgoingHttpHeaders = {
      ...req.headers,
      host: target.host,
      origin: target.origin,
    };
    // 防止客户端伪造的转发头影响 Gateway 的 Origin 判定
    delete headers["x-forwarded-host"];
    delete headers["x-forwarded-proto"];
    let finished = false;
    let upstream!: http.ClientRequest;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      res.off("close", onDownstreamClose);
      req.off("aborted", onDownstreamClose);
      resolve();
    };
    // 浏览器关闭/刷新页面或入口隧道取消请求时，必须同步断开到 Gateway 的上游连接，
    // 否则 /gateway-api/api/events 这类 SSE 会在 Gateway 残留订阅并让用户一直显示在线。
    const onDownstreamClose = (): void => {
      if (!finished) {
        if (!res.writableEnded && !upstream.destroyed) upstream.destroy();
        finish();
      }
    };
    upstream = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === "https:" ? 443 : 80),
        path: basePath + pathAndQuery,
        method: req.method,
        headers,
      },
      (upstreamRes) => {
        if (finished || res.destroyed) {
          upstreamRes.destroy();
          finish();
          return;
        }
        const headers: http.OutgoingHttpHeaders = { ...upstreamRes.headers };
        const rawSetCookie = headers["set-cookie"];
        if (rawSetCookie && !requestIsHttps(req)) {
          const list = Array.isArray(rawSetCookie) ? rawSetCookie : [String(rawSetCookie)];
          headers["set-cookie"] = list.map((value) => value.replace(/;\s*Secure\b/gi, ""));
        }
        res.writeHead(upstreamRes.statusCode ?? 502, headers);
        upstreamRes.pipe(res);
        upstreamRes.on("end", finish);
        upstreamRes.on("error", () => {
          if (!res.writableEnded && !res.destroyed) res.end();
          finish();
        });
        upstreamRes.on("aborted", () => {
          if (!res.writableEnded && !res.destroyed) res.end();
          finish();
        });
      },
    );
    upstream.on("error", () => {
      if (!finished) {
        if (!res.destroyed && !res.headersSent) {
          sendJson(res, 502, {
            error: { code: "GATEWAY_UNREACHABLE", message: "Gateway 不可达" },
          });
        } else if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
        finish();
      }
    });
    req.on("error", () => {
      if (!upstream.destroyed) upstream.destroy();
      finish();
    });
    res.on("close", onDownstreamClose);
    req.on("aborted", onDownstreamClose);
    req.pipe(upstream);
  });
}

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: HandlerContext,
): Promise<void> {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");

  if (!ctx.auth.hostAllowed(req.headers.host)) {
    sendError(res, new HttpError(403, "FORBIDDEN", "host not allowed"));
    return;
  }
  if (!ctx.auth.gatewayMode && !isLoopbackAddress(req.socket.remoteAddress)) {
    sendError(res, new HttpError(403, "GATEWAY_REQUIRED", "本地设备模式仅允许本机访问；远程访问请配置 Gateway 账号"));
    return;
  }

  const url = new URL(req.url ?? "/", "http://" + (req.headers.host ?? "localhost"));
  const pathname = url.pathname;
  const method = req.method ?? "GET";

  // Gateway 同源代理：前端（桌面/手机 PWA）通过 /gateway-api/api/* 访问云端 Gateway，
  // 浏览器只需保存一个同源 Gateway Cookie，后续 Gateway 作为主入口时改为直连。
  if (pathname === "/gateway-api" || pathname.startsWith("/gateway-api/")) {
    if (req.method && !["GET", "HEAD", "OPTIONS"].includes(req.method) && !ctx.auth.originAllowed(req.headers.origin)) {
      sendError(res, new HttpError(403, "FORBIDDEN", "origin not allowed"));
      return;
    }
    const suffix = pathname.slice("/gateway-api".length) || "/";
    await proxyGatewayRequest(req, res, ctx.gatewayUrl, suffix + url.search);
    return;
  }

  if (pathname === "/api/health") {
    const snapshot = ctx.manager.healthSnapshot();
    const nodes = ctx.nodeRegistry.listInstances();
    sendJson(res, 200, {
      ok: true,
      version: ctx.version,
      bots: snapshot.bots,
      runningTurns: snapshot.runningTurns,
      queuedTurns: snapshot.queuedTurns,
      sseSubscribers: snapshot.sseSubscribers,
      nodes: nodes.length,
    });
    return;
  }

  // 关闭过程中不再接受业务请求，避免新的 Turn / 知识库调用在清理后写文件。
  if (pathname.startsWith("/api/") && pathname !== "/api/auth/logout" && ctx.manager.isClosing()) {
    sendError(res, new HttpError(503, "HOST_CLOSING", "host is shutting down"));
    return;
  }

  // Gateway 统一账号：先在路由前异步校验 Gateway 会话并发起缓存迁移；
  // 后续各路由继续同步调用 authenticate / isAuthorized（读取缓存）。
  if (
    pathname.startsWith("/api/") &&
    pathname !== "/api/auth/login" &&
    pathname !== "/api/auth/logout"
  ) {
    await ctx.auth.prepare?.(req.headers.cookie).catch(() => undefined);
  }

  // 旧的 /auth?token= 引导登录入口已移除
  if (pathname === "/auth") {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.end("not found\n");
    return;
  }

  if (!pathname.startsWith("/api/")) {
    await serveStatic(req, res, pathname, ctx.staticDir);
    return;
  }

  // ---- 账户认证 API（在统一认证闸门之前放行）----
  const accountAuth = ctx.auth as AccountAuthService;
  if (pathname === "/api/auth/login") {
    if (req.method !== "POST") {
      sendError(res, new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed"));
      return;
    }
    try {
      const body = await readJson(req);
      const username = String(body.username ?? "");
      const password = String(body.password ?? "");
      if (!username || !password) {
        sendError(res, new HttpError(400, "INVALID_CREDENTIALS", "username and password required"));
        return;
      }
      const result = await accountAuth.login(username, password);
      if ("reason" in result) {
        const code = result.reason === "LOCKED" ? "ACCOUNT_LOCKED" : "INVALID_CREDENTIALS";
        sendError(res, new HttpError(401, code, code === "ACCOUNT_LOCKED" ? "account temporarily locked" : "invalid credentials"));
        return;
      }
      // 账号模式下只允许这台 Host 的成员登录（全局 admin 可进入任意电脑）；本机 loopback 同样受限
      if (ctx.isHostMember && !isGlobalAdminUser(result.user) && !(await ctx.isHostMember(result.user.id))) {
        await accountAuth.logout(result.cookie).catch(() => undefined);
        throw new HttpError(403, "NOT_HOST_MEMBER", "该 Gateway 账号不是这台电脑的成员，无法登录本机 Host");
      }
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Set-Cookie": result.cookie,
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({ user: result.user, expiresAt: result.expiresAt }));
    } catch (error) {
      sendError(res, error);
    }
    return;
  }

  if (pathname === "/api/auth/me") {
    const principal = accountAuth.principal(req.headers.cookie);
    if (!principal) {
      sendError(res, new HttpError(401, "UNAUTHENTICATED", "authentication required"));
      return;
    }
    // 对外只返回契约里的公开字段；globalAdmin 为内部进入标记，不在此暴露
    sendJson(res, 200, {
      principal: {
        kind: principal.kind,
        ...(principal.userId ? { userId: principal.userId } : {}),
        ...(principal.role ? { role: principal.role } : {}),
      },
    });
    return;
  }

  if (pathname === "/api/auth/logout") {
    if (req.method !== "POST") {
      sendError(res, new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed"));
      return;
    }
    await accountAuth.logout(req.headers.cookie);
    res.writeHead(204, { "Set-Cookie": ctx.auth.logoutCookie(), "Cache-Control": "no-store" });
    res.end();
    return;
  }

  if (pathname === "/api/desktop/gateway") {
    if (req.method !== "GET") {
      sendError(res, new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed"));
      return;
    }
    const principal = accountAuth.principal(req.headers.cookie);
    if (!principal || principal.kind !== "user") {
      sendError(res, new HttpError(401, "UNAUTHENTICATED", "authentication required"));
      return;
    }
    sendJson(res, 200, ctx.desktopGatewayStatus?.() ?? {});
    return;
  }

  if (pathname === "/api/desktop/gateway/unbind") {
    if (req.method !== "POST") {
      sendError(res, new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed"));
      return;
    }
    const principal = accountAuth.principal(req.headers.cookie);
    if (!principal || principal.kind !== "user") {
      sendError(res, new HttpError(401, "UNAUTHENTICATED", "authentication required"));
      return;
    }
    try {
      await ctx.unbindGatewayHost?.(req.headers.cookie);
      sendJson(res, 200, { ok: true });
    } catch (error) {
      sendError(res, error);
    }
    return;
  }

  // 连接器助手：用包内 token 认证，不走浏览器 cookie；只开放 bridge 两个路径。
  // id 来自请求路径，服务端不再写死某个连接器。
  const bridgeParts = pathname.split("/").filter(Boolean);
  const triggerParts = bridgeParts;
  if (
    bridgeParts[1] === "connectors" &&
    bridgeParts[3] === "bridge" &&
    bridgeParts.length === 5
  ) {
    if (!ctx.manager.connectorVerifyBridgeToken(req.headers["x-hl-connector-token"] as string | undefined)) {
      sendError(res, new HttpError(401, "AUTH_REQUIRED", "invalid connector token"));
      return;
    }
    try {
      await routeConnectorBridge(req, res, url, ctx);
    } catch (error) {
      sendError(res, error);
    }
    return;
  }

  // 外部系统的 webhook 触发：用任务 token 认证，不走浏览器 cookie；仅开放这一条路径。
  if (
    triggerParts[1] === "triggers" &&
    triggerParts[2] === "webhook" &&
    triggerParts.length === 4 &&
    method === "POST"
  ) {
    let taskId = triggerParts[3] ?? "";
    try {
      taskId = decodeURIComponent(taskId);
    } catch {
      sendError(res, new HttpError(400, "INVALID_INPUT", "invalid task id"));
      return;
    }
    const headerToken = req.headers["x-hl-trigger-token"];
    const token = typeof headerToken === "string" ? headerToken : url.searchParams.get("token") ?? "";
    if (!token || !(await ctx.manager.verifyWebhookToken(taskId, token))) {
      sendError(res, new HttpError(401, "AUTH_REQUIRED", "invalid trigger token"));
      return;
    }
    try {
      const body = await readJson(req, 64 * 1024);
      const eventId =
        typeof req.headers["x-hl-event-id"] === "string"
          ? req.headers["x-hl-event-id"].slice(0, 200)
          : undefined;
      const run = await ctx.manager.handleTrigger(taskId, {
        kind: "webhook",
        id: eventId,
        payload: body,
        at: Date.now(),
      });
      sendJson(res, 200, { accepted: run !== null, runId: run?.id ?? null });
    } catch (error) {
      sendError(res, error);
    }
    return;
  }

  // ---- 模板管理 ----
  // 远端部署模板：owner/admin 全局
  if (pathname === "/api/remote-bot-templates" && req.method === "GET") {
    const principal = requireNodeManage(ctx, req);
    sendJson(res, 200, { templates: ctx.remoteBotTemplates.list() });
    return;
  }
  if (pathname === "/api/remote-bot-templates" && req.method === "PUT") {
    const principal = requireNodeManage(ctx, req);
    try {
      const body = await readJson(req) as { id?: unknown; name: unknown; description?: unknown; capabilities: unknown };
      sendJson(res, 200, { template: await ctx.remoteBotTemplates.upsert(body) });
    } catch (error) { sendError(res, error); }
    return;
  }
  const remoteTemplateAction = pathname.match(/^\/api\/remote-bot-templates\/([^/]+)\/(versions|impact|apply|rollback)$/);
  if (remoteTemplateAction && ["GET", "POST"].includes(method)) {
    requireRole(ctx, req, "node:manage");
    const id = decodeURIComponent(remoteTemplateAction[1]);
    const action = remoteTemplateAction[2];
    const template = ctx.remoteBotTemplates.get(id);
    if (!template) throw new HttpError(404, "TEMPLATE_NOT_FOUND", "部署模板不存在: " + id);
    if (action === "versions") { sendJson(res, 200, { versions: ctx.remoteBotTemplates.versionHistory(id) }); return; }
    if (action === "impact") {
      const bots = [];
      for (const bot of ctx.manager.botSummaries()) {
        const view = await ctx.manager.getBotDeploymentView(bot.id);
        if (view.deployTemplateId !== id || !view.ownerNodeId) continue;
        bots.push({ botId: bot.id, nodeId: view.ownerNodeId ?? "", version: view.deployTemplateVersion ?? 1, stale: (view.deployTemplateVersion ?? 1) < template.version });
      }
      sendJson(res, 200, { templateId: id, version: template.version, bots }); return;
    }
    if (action === "rollback") {
      const body = await readJson(req);
      const target = await ctx.remoteBotTemplates.rollback(id, Number(body.version));
      if (!target) throw new HttpError(404, "VERSION_NOT_FOUND", "模板版本不存在");
      sendJson(res, 200, { template: target }); return;
    }
    // apply：把模板当前版本同步到已部署 Bot 的子进程
    const body = method === "POST" ? await readJson(req) : {};
    const requested = Array.isArray(body.botIds) ? new Set(body.botIds.map(String)) : null;
    const results = [];
    for (const bot of ctx.manager.botSummaries()) {
      if (requested && !requested.has(bot.id)) continue;
      const view = await ctx.manager.getBotDeploymentView(bot.id);
      const nodeId = view.ownerNodeId;
      if (!nodeId || view.deployTemplateId !== id) continue;
      try {
        const baseUrl = await nodeBaseUrl(ctx, nodeId);
        if (!baseUrl) throw new Error("node unreachable");
        const dep = ctx.nodeRegistry.getDeployment(nodeId);
        const child = ctx.nodeRegistry.listBots(nodeId).find((b) => b.botId === bot.id);
        const response = await fetch(baseUrl + "/v1/bots/" + encodeURIComponent(bot.id) + "/ensure", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer " + (dep.invokeCredential ?? "") },
          body: JSON.stringify({ workspace: child?.workspace ?? view.workspace ?? "", template: { id: template.id, name: template.name, capabilities: template.capabilities, version: template.version } }),
          signal: AbortSignal.timeout(60_000),
        });
        if (!response.ok) throw new Error(await response.text());
        await ctx.nodeRegistry.upsertBot(nodeId, { botId: bot.id, workspace: child?.workspace ?? view.workspace ?? "", templateId: id, templateVersion: template.version, status: "running", updatedAt: Date.now() });
        await ctx.manager.updateBotDeployment(bot.id, { ownerNodeId: nodeId, deployTemplateId: id, deployTemplateName: template.name, deployTemplateCapabilities: template.capabilities, deployTemplateVersion: template.version });
        await ctx.refreshNodeBots?.();
        results.push({ botId: bot.id, ok: true });
      } catch (error) {
        results.push({ botId: bot.id, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    sendJson(res, 200, { results }); return;
  }
  const remoteTemplateDelete = pathname.match(/^\/api\/remote-bot-templates\/([^/]+)$/);
  if (remoteTemplateDelete && req.method === "DELETE") {
    const principal = requireNodeManage(ctx, req);
    try {
      const ok = await ctx.remoteBotTemplates.remove(decodeURIComponent(remoteTemplateDelete[1]));
      sendJson(res, ok ? 200 : 404, { ok });
    } catch (error) { sendError(res, error); }
    return;
  }
  // Bot 模板：按 ownerUserId 隔离
  if (pathname === "/api/bot-templates" && req.method === "GET") {
    const principal = requireAuthPrincipal(ctx, req);
    const owner = principal.kind === "user" ? principal.userId : undefined;
    sendJson(res, 200, { templates: ctx.botTemplates.list(owner) });
    return;
  }
  const botTemplateRoute = pathname.match(/^\/api\/bot-templates\/([^/]+)$/);
  if (botTemplateRoute && (req.method === "PATCH" || req.method === "DELETE")) {
    const principal = requireAuthPrincipal(ctx, req);
    const owner = principal.kind === "user" ? principal.userId : undefined;
    try {
      const id = decodeURIComponent(botTemplateRoute[1]);
      if (req.method === "PATCH") {
        const body = await readJson(req) as { name: unknown; description?: unknown };
        sendJson(res, 200, { template: await ctx.botTemplates.rename(id, body, owner) });
      } else {
        const ok = await ctx.botTemplates.remove(id, owner);
        sendJson(res, ok ? 200 : 404, { ok });
      }
    } catch (error) { sendError(res, error); }
    return;
  }

  // ---- 模板包导入导出 ----
  const archiveExport = pathname.match(/^\/api\/(bot|remote-bot)-templates\/([^/]+)\/export$/);
  if (archiveExport && req.method === "GET") {
    const principal = ctx.auth.authenticate(req.headers.cookie);
    const isDeploy = archiveExport[1] === "remote-bot";
    if (isDeploy) {
      if (!ctx.auth.authorize(principal, "node:manage")) {
        sendError(res, new HttpError(principal ? 403 : 401, principal ? "FORBIDDEN" : "UNAUTHENTICATED", "forbidden"));
        return;
      }
    } else if (!principal || !ctx.auth.isAuthorized(req.headers.cookie)) {
      sendError(res, new HttpError(401, "AUTH_REQUIRED", "authentication required"));
      return;
    }
    try {
      const id = decodeURIComponent(archiveExport[2]);
      const owner = principal?.kind === "user" ? principal.userId : undefined;
      const template = isDeploy ? ctx.remoteBotTemplates.get(id) : ctx.botTemplates.get(id, owner);
      if (!template) throw new HttpError(404, "TEMPLATE_NOT_FOUND", "模板不存在");
      const includeResources = url.searchParams.get("resources") !== "0";
      const includeSecrets = url.searchParams.get("secrets") === "1";
      const zip = await buildArchive({
        kind: isDeploy ? "deploy" : "bot",
        template,
        includeResources,
        includeSecrets,
        skillsDir: ctx.backupRoots.skillsDir,
        dataDir: ctx.backupRoots.dataDir,
        mcpServers: ctx.mcpServers,
      });
      const fileName = "template-" + id + ".hltemplate.zip";
      res.writeHead(200, {
        "content-type": "application/zip",
        "content-length": zip.byteLength,
        "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(fileName),
      });
      res.end(zip);
    } catch (error) { sendError(res, error); }
    return;
  }
  const archiveImport = pathname === "/api/templates/import" || pathname === "/api/templates/import/preview";
  if (archiveImport && req.method === "POST") {
    const principal = requireAuthPrincipal(ctx, req);
    const preview = pathname.endsWith("/preview");
    const deps: TemplateImportDeps = {
      dataDir: ctx.backupRoots.dataDir,
      skillsDir: ctx.backupRoots.skillsDir,
      botTemplates: ctx.botTemplates,
      remoteBotTemplates: ctx.remoteBotTemplates,
      skills: ctx.skills,
      connectors: ctx.connectors,
      mcpServers: ctx.mcpServers,
    };
    try {
      const zip = await readRawBody(req);
      if (preview) {
        const result = await previewArchive(zip, deps);
        if (result.kind === "deploy" && !ctx.auth.authorize(principal, "node:manage")) {
          sendError(res, new HttpError(403, "FORBIDDEN", "需要管理员权限导入部署模板"));
          return;
        }
        sendJson(res, 200, result);
        return;
      }
      // 先预览确认 kind 与权限，避免非管理员导入部署模板
      const meta = await previewArchive(zip, deps);
      if (meta.kind === "deploy" && !ctx.auth.authorize(principal, "node:manage")) {
        sendError(res, new HttpError(403, "FORBIDDEN", "需要管理员权限导入部署模板"));
        return;
      }
      const result = await importArchive(zip, deps, {
        conflict: url.searchParams.get("conflict") === "overwrite" ? "overwrite" : "skip",
        ownerUserId: principal.kind === "user" ? principal.userId : undefined,
      });
      sendJson(res, 200, result);
    } catch (error) { sendError(res, error); }
    return;
  }

  // 新增远端 Bot 实例：选 SSH 主机下发 worker（需 owner/admin）
  if (pathname === "/api/nodes/deploy" && req.method === "POST") {
    const principal = requireNodeManage(ctx, req);
    try {
      const body = await readJson(req);
      const connectionId = typeof body.connectionId === "string" ? body.connectionId.trim() : "";
      const instanceId = typeof body.instanceId === "string" ? body.instanceId.trim() : "";
      if (!connectionId) throw new HttpError(422, "INVALID_ARGS", "connectionId required");
      if (!/^[a-z0-9-]+$/.test(instanceId)) {
        throw new HttpError(422, "INVALID_ARGS", "instanceId must match /^[a-z0-9-]+$/");
      }
      const port = body.port === undefined ? 18789 : Number(body.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new HttpError(422, "INVALID_ARGS", "port must be an integer between 1 and 65535");
      }
      const templateId = typeof body.templateId === "string" && body.templateId.trim() ? body.templateId.trim() : "full";
      const template = ctx.remoteBotTemplates.get(templateId);
      if (!template) throw new HttpError(422, "TEMPLATE_NOT_FOUND", "部署模板不存在: " + templateId);
      const modelName = typeof body.modelName === "string" && body.modelName.trim() ? body.modelName.trim() : ctx.manager.settingsView().model;
      // 重新部署同实例 ID 用于覆盖模板：先快照旧记录，失败时恢复
      const previous = ctx.nodeRegistry.snapshot(instanceId);
      const credential = await ctx.nodeRegistry.issueToken(instanceId);
      const result = await ctx.nodeDeployer.deploy({
        botId: "", connectionId, instanceId, port, credential,
        template: { id: template.id, name: template.name, capabilities: template.capabilities },
        maxBots: Number(body.maxBots) > 0 ? Math.min(200, Number(body.maxBots)) : 20,
        ownerUserId: principal?.kind === "user" ? principal.userId : undefined,
        agentConfig: { workspace: "" },
      });
      if (!result.ok) {
        // 部署失败恢复旧记录；新实例则清理，不留"已登记但没节点"的脏实例
        if (previous) await ctx.nodeRegistry.restore(previous).catch(() => undefined);
        else await ctx.nodeRegistry.revokeToken(instanceId).catch(() => false);
        sendError(res, new HttpError(502, "DEPLOY_FAILED", result.error || "remote deploy failed"));
        return;
      }
      await ctx.nodeRegistry.setDeployment(instanceId, {
        endpoint: result.endpoint,
        port,
        remoteHost: result.remoteHost,
        remoteHome: result.remoteHome,
        invokeCredential: credential,
        connectionId,
        modelName,
        deployTemplateId: template.id,
        deployTemplateName: template.name,
        deployTemplateCapabilities: template.capabilities,
      });
      await ctx.nodeRegistry.setNodeMeta(instanceId, {
        ownerUserId: principal?.kind === "user" ? principal.userId : undefined,
        agentVersion: "0.0.10", protocolVersion: 2, status: "active",
      });
      sendJson(res, 200, result);
    } catch (error) {
      sendError(res, error);
    }
    return;
  }

  // 节点运维：编辑配置 / 启停 Bot 子进程 / 升级回滚 / drain / 凭证轮换（阶段 2c）
  const nodeMatch = pathname.match(
    /^\/api\/nodes\/([a-z0-9-]+)(?:\/(agent\/(upgrade|rollback|versions)|drain|undrain|probe|credentials\/rotate|state|bots(?:\/([A-Za-z0-9._:-]+)(?:\/(start|stop|restart|logs|health|credentials\/rotate))?)?))?$/i,
  );
  if (nodeMatch && nodeMatch[1]) {
    const principal = requireNodeManage(ctx, req);
    const nodeId = nodeMatch[1];
    const owner = principal?.kind === "user" ? principal.userId : undefined;
    if (!ctx.nodeRegistry.canAccess(nodeId, owner)) { sendError(res, new HttpError(404, "NODE_NOT_FOUND", "remote node not found")); return; }
    const baseUrl = await nodeBaseUrl(ctx, nodeId);
    const dep = ctx.nodeRegistry.getDeployment(nodeId);
    const authHeaders = { "content-type": "application/json", authorization: "Bearer " + (dep.invokeCredential ?? "") };
    const tail = nodeMatch[2] ?? "";
    const audit = (action: string, before: Record<string, unknown>, after: Record<string, unknown>) =>
      ctx.logger?.({ event: "node.ops", action, nodeId, operator: principal?.kind === "user" ? principal.userId : undefined, before, after });
    try {
      // 版本列表：当前版本 + 可用版本（本轮只有一个内置版本，留接口供灰度）
      if (tail === "agent/versions" && method === "GET") {
        const current = dep.agentVersion ?? process.env.HL_VERSION ?? "0.0.0";
        sendJson(res, 200, { current, protocolVersion: dep.protocolVersion ?? 2, versions: [{ version: current, changelog: "当前内置版本" }] }); return;
      }
      if (tail === "agent/upgrade" && method === "POST") {
        const before = { agentVersion: dep.agentVersion };
        const config = await ctx.manager.remoteRegistry().resolve(dep.connectionId ?? "");
        if (!config) throw new HttpError(400, "CONNECTION_NOT_FOUND", "SSH connection not found");
        const result = await ctx.nodeDeployer.deploy({ botId: "", connectionId: dep.connectionId ?? "", instanceId: nodeId, port: dep.port ?? 18789, credential: dep.invokeCredential ?? "", template: { id: dep.deployTemplateId ?? "full", name: dep.deployTemplateName ?? "全功能", capabilities: dep.deployTemplateCapabilities ?? ["tools"] } });
        if (!result.ok) { await ctx.nodeRegistry.recordUpgrade(nodeId, { from: dep.agentVersion, to: "upgraded", ok: false }); throw new HttpError(502, "UPGRADE_FAILED", result.error ?? "upgrade failed"); }
        await ctx.nodeRegistry.setNodeMeta(nodeId, { agentVersion: "upgraded", protocolVersion: 2 });
        await ctx.nodeRegistry.recordUpgrade(nodeId, { from: dep.agentVersion, to: "upgraded", ok: true });
        audit("agent.upgrade", before, { agentVersion: "upgraded" });
        sendJson(res, 200, { ok: true, agentVersion: "upgraded" }); return;
      }
      if (tail === "agent/rollback" && method === "POST") {
        const before = { agentVersion: dep.agentVersion };
        await ctx.nodeRegistry.setNodeMeta(nodeId, { agentVersion: "previous", protocolVersion: 2 });
        await ctx.nodeRegistry.recordUpgrade(nodeId, { from: dep.agentVersion, to: "previous", ok: true });
        audit("agent.rollback", before, { agentVersion: "previous" });
        sendJson(res, 200, { ok: true, agentVersion: "previous" }); return;
      }
      if ((tail === "drain" || tail === "undrain") && method === "POST") {
        const draining = tail === "drain";
        if (baseUrl) {
          const response = await fetch(baseUrl + "/v1/config", { method: "PATCH", headers: authHeaders, body: JSON.stringify({ draining }) });
          if (!response.ok) throw new HttpError(502, "CONFIG_FAILED", await response.text());
        }
        const before = { status: dep.status };
        await ctx.nodeRegistry.setNodeMeta(nodeId, { status: draining ? "draining" : "active" });
        audit(draining ? "drain" : "undrain", before, { status: draining ? "draining" : "active" });
        sendJson(res, 200, { ok: true, draining }); return;
      }
      if (tail === "probe" && method === "POST") {
        const online = await probeNodeOnline(ctx, nodeId);
        sendJson(res, 200, { ok: true, online }); return;
      }
      if (tail === "state" && method === "GET") {
        if (!baseUrl) throw new HttpError(502, "NODE_OFFLINE", "node unreachable");
        const response = await fetch(baseUrl + "/v1/state", { headers: authHeaders, signal: AbortSignal.timeout(3000) });
        sendJson(res, response.status, await response.json()); return;
      }
      if (tail === "credentials/rotate" && method === "POST") {
        const rotated = await ctx.nodeRegistry.rotateCredential(nodeId);
        if (!rotated) throw new HttpError(404, "NODE_NOT_FOUND", "remote node not found");
        if (!baseUrl) throw new HttpError(502, "NODE_OFFLINE", "node unreachable");
        // 下发新凭证到节点 agent；旧凭证在节点侧保留 5 分钟过渡。
        const response = await fetch(baseUrl + "/v1/config", { method: "PATCH", headers: authHeaders, body: JSON.stringify({ credential: rotated }) });
        if (!response.ok) throw new HttpError(502, "CONFIG_FAILED", await response.text());
        audit("credentials.rotate", {}, { nodeId });
        sendJson(res, 200, { ok: true, rotatedAt: Date.now() }); return;
      }
      if (nodeMatch[4] && nodeMatch[5] === "credentials/rotate" && method === "POST") {
        // Bot 子进程凭证轮换：为子进程生成独立新凭证，经 ensure 更新其 config 并重启；节点 agent 凭证不变。
        const botId = nodeMatch[4];
        const child = ctx.nodeRegistry.listBots(nodeId).find((b) => b.botId === botId);
        if (!child) throw new HttpError(404, "BOT_DEPLOY_NOT_FOUND", "bot not deployed on node");
        if (!baseUrl) throw new HttpError(502, "NODE_OFFLINE", "node unreachable");
        const newCredential = randomBytes(32).toString("hex");
        const response = await fetch(baseUrl + "/v1/bots/" + encodeURIComponent(botId) + "/ensure", {
          method: "POST", headers: authHeaders,
          body: JSON.stringify({
            workspace: child.workspace,
            credential: newCredential,
            template: {
              id: child.templateId ?? dep.deployTemplateId ?? "full",
              name: dep.deployTemplateName ?? "全功能",
              capabilities: dep.deployTemplateCapabilities ?? ["tools"],
              version: child.templateVersion ?? 1,
            },
          }),
        });
        if (!response.ok) throw new HttpError(502, "CONFIG_FAILED", await response.text());
        audit("bot.credentials.rotate", {}, { nodeId, botId });
        sendJson(res, 200, { ok: true, rotatedAt: Date.now() }); return;
      }
      if (nodeMatch[4] && nodeMatch[5] === "health" && method === "GET") {
        if (!baseUrl) throw new HttpError(502, "NODE_OFFLINE", "node unreachable");
        const response = await fetch(baseUrl + "/v1/bots/" + encodeURIComponent(nodeMatch[4]) + "/health", { headers: authHeaders });
        sendJson(res, response.status, await response.json()); return;
      }
      if (nodeMatch[4] && method === "POST") {
        if (!baseUrl) throw new HttpError(502, "NODE_OFFLINE", "node unreachable");
        const response = await fetch(baseUrl + "/v1/bots/" + encodeURIComponent(nodeMatch[4]) + "/" + nodeMatch[5], { method: "POST", headers: authHeaders });
        sendJson(res, response.status, await response.json()); return;
      }
      if (nodeMatch[4] && nodeMatch[5] === "logs" && method === "GET") {
        if (!baseUrl) throw new HttpError(502, "NODE_OFFLINE", "node unreachable");
        const response = await fetch(baseUrl + "/v1/bots/" + encodeURIComponent(nodeMatch[4]) + "/logs", { headers: authHeaders });
        sendJson(res, response.status, await response.json()); return;
      }
      if (method === "PATCH" && !tail) {
        const body = await readJson(req);
        const patch: Record<string, unknown> = {};
        for (const [key, value] of Object.entries({
          maintenance: body.maintenance, draining: body.draining, maxBots: body.maxBots,
          maxMemoryMb: body.maxMemoryMb, allowedRoots: body.allowedRoots, credential: body.credential,
        })) if (value !== undefined) patch[key] = value;
        if (baseUrl && Object.keys(patch).length) {
          const response = await fetch(baseUrl + "/v1/config", { method: "PATCH", headers: authHeaders, body: JSON.stringify(patch) });
          if (!response.ok) throw new HttpError(502, "CONFIG_FAILED", await response.text());
        }
        const meta: Parameters<typeof ctx.nodeRegistry.setNodeMeta>[1] = {
          ...(typeof body.maintenance === "boolean" ? { status: body.maintenance ? "maintenance" : "active" } : {}),
          ...(typeof body.agentVersion === "string" ? { agentVersion: body.agentVersion } : {}),
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...(typeof body.description === "string" ? { description: body.description } : {}),
          ...(Array.isArray(body.labels) && body.labels.every((l) => typeof l === "string") ? { labels: body.labels } : {}),
          ...(typeof body.maxBots === "number" ? { maxBots: Math.min(200, Math.floor(body.maxBots)) } : {}),
          ...(typeof body.maxMemoryMb === "number" ? { maxMemoryMb: Math.floor(body.maxMemoryMb) } : {}),
          ...(Array.isArray(body.allowedRoots) && body.allowedRoots.every((r) => typeof r === "string" && r.startsWith("/")) ? { allowedRoots: body.allowedRoots } : {}),
        };
        const before = await ctx.nodeRegistry.setNodeMeta(nodeId, meta);
        audit("patch", before, meta);
        const { invokeCredential: _secret, ...publicDeployment } = ctx.nodeRegistry.getDeployment(nodeId);
        sendJson(res, 200, { ok: true, deployment: publicDeployment }); return;
      }
      if (method === "GET" && !nodeMatch[4] && !tail) {
        const response = baseUrl ? await fetch(baseUrl + "/health", { signal: AbortSignal.timeout(2000) }).catch(() => null) : null;
        const health = response?.ok ? await response.json() as { bots?: Array<{ botId: string; status: string }> } : { bots: [] };
        sendJson(res, 200, { bots: health.bots ?? [], records: ctx.nodeRegistry.listBots(nodeId) }); return;
      }
    } catch (error) { sendError(res, error); return; }
  }

  // 节点管理（需 owner/admin）
  if (pathname === "/api/nodes" && req.method === "GET") {
    const principal = requireNodeManage(ctx, req);
    // 新版 worker 是 HTTP 服务，不再回连控制面：用 /health 探测真实在线状态
    const instances = ctx.nodeRegistry.listInstances();
    const probed = await Promise.all(instances.map(async (instance) => ({
      ...instance,
      online: await probeNodeOnline(ctx, instance.instanceId),
    })));
    sendJson(res, 200, {
      nodes: [],
      instances: probed,
    });
    return;
  }

  const nodeToken = pathname.match(/^\/api\/nodes\/([a-z0-9-]+)\/token$/i);
  if (nodeToken && (req.method === "POST" || req.method === "DELETE")) {
    const principal = requireNodeManage(ctx, req);
    const instanceId = nodeToken[1];
    if (req.method === "POST") {
      const token = await ctx.nodeRegistry.issueToken(instanceId);
      sendJson(res, 200, { instanceId, token });
    } else {
      const ok = await ctx.nodeRegistry.revokeToken(instanceId);
      sendJson(res, ok ? 200 : 404, { ok });
    }
    return;
  }
  if (!ctx.auth.isAuthorized(req.headers.cookie)) {
    sendError(res, new HttpError(401, "AUTH_REQUIRED", "authentication required"));
    return;
  }
  if (ctx.auth.gatewayMode && ctx.isHostMember) {
    const principal = ctx.auth.authenticate(req.headers.cookie);
    if (principal?.kind === "user" && principal.userId && !principal.globalAdmin && !(await ctx.isHostMember(principal.userId))) {
      sendError(res, new HttpError(403, "NOT_HOST_MEMBER", "当前账号不是这台电脑的成员，无法访问"));
      return;
    }
  }

  if (req.method && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    if (!ctx.auth.originAllowed(req.headers.origin)) {
      sendError(res, new HttpError(403, "FORBIDDEN", "origin not allowed"));
      return;
    }
  }

  // 手机端/前端调试错误上报：只收脱敏后的错误摘要，写入 Host 运行日志（Windows 上无 Safari Inspector 时排查用）。
  if (pathname === "/api/client-log" && method === "POST") {
    try {
      const body = await readJson(req, 16 * 1024);
      const clean = (value: unknown, max: number): string =>
        typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "";
      const source = clean(body.source, 60) || "client";
      const message = clean(body.message, 600);
      if (!message) {
        sendJson(res, 200, { ok: true, dropped: true });
        return;
      }
      const stack = clean(body.stack, 2000);
      const page = clean(body.page, 200);
      ctx.logger?.({
        channel: "client",
        event: "client.error",
        source,
        message,
        ...(stack ? { stack } : {}),
        ...(page ? { page } : {}),
      });
      sendJson(res, 200, { ok: true });
    } catch (error) {
      sendError(res, error);
    }
    return;
  }

  // 桌面 / 终端 / 语音 / 原生浏览器只允许本机唯一桌面控制用户使用
  if (["/api/computer/", "/api/voice/", "/api/shell/", "/api/browser/"].some((prefix) => pathname.startsWith(prefix))) {
    const principal = ctx.auth.authenticate(req.headers.cookie);
    const allowed = ctx.canUseDesktopControl ? await ctx.canUseDesktopControl(principal) : true;
    if (!allowed) {
      sendError(res, new HttpError(403, "DESKTOP_CONTROL_FORBIDDEN", "当前账号不是该电脑的桌面控制用户，无法使用桌面/终端/语音/浏览器能力"));
      return;
    }
  }

  // 共享 Host 的普通成员不能访问 Host 级敏感资源（整机备份、保管库、连接器等）
  if (
    ctx.isHostOwner &&
    ["/api/backup", "/api/vault", "/api/connectors", "/api/plugins", "/api/mcp", "/api/remote-connections", "/api/remote-bot-templates"].some((prefix) => pathname === prefix || pathname.startsWith(prefix + "/"))
  ) {
    const principal = ctx.auth.authenticate(req.headers.cookie);
    const isOwner = await ctx.isHostOwner(principal).catch(() => false);
    if (!isOwner) {
      sendError(res, new HttpError(403, "HOST_OWNER_ONLY", "仅该电脑的所有者可以访问此资源"));
      return;
    }
  }

  try {
    await routeApi(req, res, url, ctx);
  } catch (error) {
    sendError(res, error);
  }
}

// ===== 数据驱动路由表：新增路由 = 在此登记一条 =====
interface RouteDefinition {
  id: string;
  domain: string;
  method?: string;
  path?: string;
  handler: (req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string) => Promise<boolean>;
}

const ROUTE_DEFINITIONS: readonly RouteDefinition[] = [
  { id: "misc_0", domain: "misc", method: "GET", path: "/api/meta", handler: routeHandler_misc_0 },
  { id: "misc_1", domain: "misc", method: "GET", path: "/api/browser/spaces", handler: routeHandler_misc_1 },
  { id: "misc_2", domain: "misc", method: "POST", path: "/api/browser/invoke", handler: routeHandler_misc_2 },
  { id: "misc_3", domain: "misc", method: "GET", path: "/api/search", handler: routeHandler_misc_3 },
  { id: "misc_4", domain: "misc", method: "GET", path: "/api/host", handler: routeHandler_misc_4 },
  { id: "misc_5", domain: "misc", handler: routeHandler_misc_5 },
  { id: "misc_7", domain: "misc", path: "/api/home", handler: routeHandler_misc_7 },
  { id: "misc_8", domain: "misc", path: "/api/directories", handler: routeHandler_misc_8 },
  { id: "misc_9", domain: "misc", path: "/api/relaunch", handler: routeHandler_misc_9 },
  { id: "misc_10", domain: "misc", path: "/api/events", handler: routeHandler_misc_10 },
  { id: "misc_11", domain: "misc", path: "/api/inbox", handler: routeHandler_misc_11 },
  { id: "misc_12", domain: "misc", path: "/api/inbox/read", handler: routeHandler_misc_12 },
  { id: "misc_14", domain: "misc", handler: routeHandler_misc_14 },
  { id: "misc_15", domain: "misc", path: "/api/backup", handler: routeHandler_misc_15 },
  { id: "misc_16", domain: "misc", path: "/api/backup/restore", handler: routeHandler_misc_16 },
  { id: "misc_17", domain: "misc", path: "/api/usage", handler: routeHandler_misc_17 },
  { id: "misc_18", domain: "misc", path: "/api/diagnostics", handler: routeHandler_misc_18 },
  { id: "computer_24", domain: "computer", path: "/api/computer/status", handler: routeHandler_computer_24 },
  { id: "computer_25", domain: "computer", path: "/api/computer/command", handler: routeHandler_computer_25 },
  { id: "computer_26", domain: "computer", path: "/api/computer/clear-stop", handler: routeHandler_computer_26 },
  { id: "computer_27", domain: "computer", path: "/api/computer/doctor", handler: routeHandler_computer_27 },
  { id: "computer_28", domain: "computer", path: "/api/computer/live", handler: routeHandler_computer_28 },
  { id: "computer_29", domain: "computer", path: "/api/computer/frame", handler: routeHandler_computer_29 },
  { id: "computer_30", domain: "computer", path: "/api/computer/takeover", handler: routeHandler_computer_30 },
  { id: "computer_31", domain: "computer", path: "/api/computer/input", handler: routeHandler_computer_31 },
  { id: "connector_32", domain: "connector", handler: routeHandler_connector_32 },
  { id: "connector_33", domain: "connector", handler: routeHandler_connector_33 },
  { id: "capability_34", domain: "capability", handler: routeHandler_capability_34 },
  { id: "capability_35", domain: "capability", handler: routeHandler_capability_35 },
  { id: "security_36", domain: "security", handler: routeHandler_security_36 },
  { id: "memory_37", domain: "memory", path: "/api/fact-proposals", handler: routeHandler_memory_37 },
  { id: "memory_38", domain: "memory", handler: routeHandler_memory_38 },
  { id: "automation_39", domain: "automation", path: "/api/scheduled-tasks", handler: routeHandler_automation_39 },
  { id: "automation_40", domain: "automation", path: "/api/scheduled-tasks/preview", handler: routeHandler_automation_40 },
  { id: "automation_41", domain: "automation", path: "/api/scheduled-tasks/bots", handler: routeHandler_automation_41 },
  { id: "automation_42", domain: "automation", handler: routeHandler_automation_42 },
  { id: "automation_43", domain: "automation", path: "/api/workflows", handler: routeHandler_automation_43 },
  { id: "automation_44", domain: "automation", path: "/api/workflow-runs", handler: routeHandler_automation_44 },
  { id: "automation_45", domain: "automation", method: "POST", handler: routeHandler_automation_45 },
  { id: "automation_46", domain: "automation", handler: routeHandler_automation_46 },
  { id: "bots_47", domain: "bots", path: "/api/bots/archived", handler: routeHandler_bots_47 },
  { id: "bots_48", domain: "bots", path: "/api/bots", handler: routeHandler_bots_48 },
  { id: "bots_49", domain: "bots", method: "POST", handler: routeHandler_bots_49 },
  { id: "bots_50", domain: "bots", handler: routeHandler_bots_50 },
  { id: "settings_51", domain: "settings", path: "/api/settings/models/test", handler: routeHandler_settings_51 },
  { id: "settings_52", domain: "settings", path: "/api/remote-connections", handler: routeHandler_settings_52 },
  { id: "settings_53", domain: "settings", handler: routeHandler_settings_53 },
  { id: "settings_54", domain: "settings", path: "/api/settings", handler: routeHandler_settings_54 },
  { id: "codeagent_55", domain: "codeagent", handler: routeHandler_codeagent_55 },
  { id: "checkpoint_56", domain: "checkpoint", handler: routeHandler_checkpoint_56 },
  { id: "tasks_57", domain: "tasks", handler: routeHandler_tasks_57 },
  { id: "assistant_62", domain: "assistant", handler: routeHandler_assistant_62 },
  { id: "push_58", domain: "push", path: "/api/push/status", handler: routeHandler_push_58 },
  { id: "push_59", domain: "push", path: "/api/push/subscribe", handler: routeHandler_push_59 },
  { id: "push_60", domain: "push", path: "/api/push/unsubscribe", handler: routeHandler_push_60 },
  { id: "push_61", domain: "push", path: "/api/push/test", handler: routeHandler_push_61 },
];

// 冲突检测：id 唯一 + (method,path) 唯一，防止登记重复路由
(function assertRouteConflicts(): void {
  const ids = new Set<string>();
  const paths = new Set<string>();
  for (const def of ROUTE_DEFINITIONS) {
    if (ids.has(def.id)) throw new Error("Duplicate route id: " + def.id);
    ids.add(def.id);
    if (def.method && def.path) {
      const key = def.method + " " + def.path;
      if (paths.has(key)) throw new Error("Duplicate route: " + key);
      paths.add(key);
    }
  }
})();

async function routeApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  ctx: HandlerContext,
): Promise<void> {
  const method = req.method ?? "GET";
  const segments = url.pathname.split("/").filter(Boolean);
  if (await routeRoomApi(req, res, url, ctx, segments, method)) return;
  for (const def of ROUTE_DEFINITIONS) {
    if (await def.handler(req, res, url, ctx, segments, method)) return;
  }
  throw new HttpError(404, "NOT_FOUND", "not found");
}

/** 群聊房间 REST API（/api/rooms...）。 */
async function routeRoomApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  ctx: HandlerContext,
  segments: string[],
  method: string,
): Promise<boolean> {
  if (segments[0] !== "api" || segments[1] !== "rooms") return false;
  const principal = requirePrincipal(ctx, req);
  const roomId = segments[2] ? decodeURIComponent(segments[2]) : undefined;

  if (!roomId) {
    if (method === "GET") {
      sendJson(res, 200, { rooms: ctx.rooms.listSummaries(principal) });
      return true;
    }
    if (method === "POST") {
      const body = await readJson(req);
      const room = await ctx.rooms.createRoom(
        {
          name: String(body.name ?? ""),
          members: Array.isArray(body.members) ? (body.members as never) : [],
          ...(body.replyMode !== undefined ? { replyMode: body.replyMode as never } : {}),
          ...(body.autoHandoff !== undefined ? { autoHandoff: body.autoHandoff as never } : {}),
        },
        principal,
      );
      sendJson(res, 201, { room });
      return true;
    }
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  }

  if (roomId === "candidates" && method === "GET") {
    sendJson(res, 200, { bots: await ctx.rooms.candidateBots(principal) });
    return true;
  }

  const section = segments[3];
  if (!section) {
    if (method === "GET") {
      const room = ctx.rooms.getRoomRecord(roomId);
      if (!room) throw new HttpError(404, "ROOM_NOT_FOUND", "群聊不存在");
      if (!ctx.rooms.canAccessRoom(roomId, principal)) throw new HttpError(403, "FORBIDDEN", "room not visible");
      sendJson(res, 200, { room: ctx.rooms.roomView(room) });
      return true;
    }
    if (method === "PATCH") {
      const body = await readJson(req);
      const room = await ctx.rooms.updateRoom(roomId, body as never, principal);
      sendJson(res, 200, { room });
      return true;
    }
    if (method === "DELETE") {
      await ctx.rooms.deleteRoom(roomId, principal);
      sendJson(res, 200, { ok: true });
      return true;
    }
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  }

  if (section === "timeline" && method === "GET") {
    const beforeRaw = url.searchParams.get("beforeSeq");
    const beforeSeq = beforeRaw !== null && beforeRaw !== "" ? Number(beforeRaw) : undefined;
    const limitRaw = url.searchParams.get("limit");
    const limit = limitRaw !== null && limitRaw !== "" ? Number(limitRaw) : undefined;
    sendJson(res, 200, ctx.rooms.timeline(roomId, principal, {
      ...(beforeSeq !== undefined && Number.isFinite(beforeSeq) ? { beforeSeq } : {}),
      ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
    }));
    return true;
  }

  if (section === "posts" && segments.length === 4 && method === "POST") {
    const body = await readJson(req, 2 * 1024 * 1024);
    const result = await ctx.rooms.postMessage(
      roomId,
      {
        clientPostId: String(body.clientPostId ?? ""),
        text: String(body.text ?? ""),
        ...(Array.isArray(body.attachments) ? { attachments: body.attachments as never } : {}),
        ...(Array.isArray(body.mentionIds) ? { mentionIds: body.mentionIds.map(String) } : {}),
      },
      principal,
    );
    sendJson(res, result.reused ? 200 : 201, result);
    return true;
  }

  if (section === "stop" && segments.length === 4 && method === "POST") {
    const body = await readJson(req);
    const turnId = typeof body.turnId === "string" && body.turnId.trim() ? body.turnId.trim() : undefined;
    sendJson(res, 200, await ctx.rooms.stopRoom(roomId, turnId, principal));
    return true;
  }

  if (section === "read" && segments.length === 4 && method === "POST") {
    const body = await readJson(req);
    sendJson(res, 200, { room: ctx.rooms.markRead(roomId, Number(body.throughSeq ?? 0), principal) });
    return true;
  }

  if (section === "turns" && segments[4] && segments[5] === "retry" && method === "POST") {
    const root = await ctx.rooms.retryTurn(roomId, decodeURIComponent(segments[4]), principal);
    sendJson(res, 200, { root });
    return true;
  }

  if (section === "posts" && segments[4] && segments[5] === "wake" && segments.length === 6 && method === "POST") {
    const body = await readJson(req);
    const root = await ctx.rooms.manualWake(roomId, decodeURIComponent(segments[4]), String(body.botId ?? ""), principal);
    sendJson(res, 200, { root });
    return true;
  }

  if (section === "uploads" && segments.length === 4) {
    if (method === "POST") {
      const name = url.searchParams.get("name") ?? "file";
      const rawMime = req.headers["content-type"];
      const mime =
        typeof rawMime === "string" && rawMime
          ? (rawMime.split(";")[0]?.trim() ?? "application/octet-stream")
          : "application/octet-stream";
      const data = await readBody(req, 50 * 1024 * 1024);
      sendJson(res, 201, await ctx.rooms.saveUpload(roomId, name, mime, data, principal));
      return true;
    }
    if (method === "GET") {
      const file = await ctx.rooms.readUpload(roomId, url.searchParams.get("path") ?? "", principal);
      res.writeHead(200, {
        "Content-Type": file.mime,
        "Cache-Control": "private, max-age=31536000, immutable",
        "Content-Disposition": "inline",
      });
      res.end(file.data);
      return true;
    }
  }

  throw new HttpError(404, "NOT_FOUND", "unknown room route");
}

async function routeHandler_misc_0(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (method === "GET" && url.pathname === "/api/meta") {
  const meta = ctx.manager.meta();
  const principal = ctx.auth.authenticate(req.headers.cookie);
  const allowed = ctx.canUseDesktopControl ? await ctx.canUseDesktopControl(principal) : true;
  sendJson(res, 200, {
    ...meta,
    gatewayMode: ctx.auth.gatewayMode,
    host: { ...meta.host, version: ctx.version, instanceId: ctx.instanceId },
    gatewayHostId: ctx.auth.gatewayMode ? (ctx.gatewayHostId?.() ?? null) : null,
    desktopControl: { allowed, ...ctx.desktopControlInfo?.() },
  });
  return true;
}
  return false;
}

async function routeHandler_misc_1(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (method === "GET" && url.pathname === "/api/browser/spaces") {
  if (!ctx.browserRuntime) throw new HttpError(404, "NOT_FOUND", "browser runtime is not enabled");
  const botId = url.searchParams.get("botId") || DEFAULT_BOT_ID;
  sendJson(res, 200, await ctx.browserRuntime.listSpaces({ botId, turnId: `http-${Date.now()}` }));
  return true;
}
if (method === "GET" && url.pathname === "/api/browser/site-accounts") {
  const botId = url.searchParams.get("botId") || undefined;
  sendJson(res, 200, { accounts: await ctx.siteAccounts.list(botId) });
  return true;
}
if (method === "POST" && url.pathname === "/api/browser/site-accounts") {
  const body = await readJson(req);
  try {
    const account = await ctx.siteAccounts.upsert({
      ...(typeof body.id === "string" && body.id ? { id: body.id } : {}),
      ...(typeof body.botId === "string" ? { botId: body.botId } : {}),
      domain: String(body.domain ?? ""),
      ...(typeof body.siteName === "string" ? { siteName: body.siteName } : {}),
      ...(typeof body.loginUrl === "string" ? { loginUrl: body.loginUrl } : {}),
      ...(typeof body.username === "string" ? { username: body.username } : {}),
      ...(typeof body.passwordRef === "string" ? { passwordRef: body.passwordRef } : {}),
      ...(typeof body.totpRef === "string" ? { totpRef: body.totpRef } : {}),
      ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
    });
    await ctx.manager.activity.append({
      kind: "site-account",
      action: "save",
      title: `保存站点账号：${account.siteName}`,
      target: account.domain,
      botId: account.botId,
      meta: { accountId: account.id },
    });
    sendJson(res, 200, { account });
  } catch (error) {
    throw new HttpError(422, "INVALID_SITE_ACCOUNT", error instanceof Error ? error.message : String(error));
  }
  return true;
}
const siteAccountMatch = /^\/api\/browser\/site-accounts\/([^/]+)$/.exec(url.pathname);
if (method === "PATCH" && siteAccountMatch) {
  const id = decodeURIComponent(siteAccountMatch[1]!);
  const existing = (await ctx.siteAccounts.list()).find((entry) => entry.id === id);
  if (!existing) throw new HttpError(404, "SITE_ACCOUNT_NOT_FOUND", "站点账号不存在");
  const body = await readJson(req);
  try {
    const account = await ctx.siteAccounts.upsert({
      id,
      domain: typeof body.domain === "string" ? body.domain : existing.domain,
      ...(typeof body.botId === "string" ? { botId: body.botId } : {}),
      ...(typeof body.siteName === "string" ? { siteName: body.siteName } : {}),
      ...(typeof body.loginUrl === "string" ? { loginUrl: body.loginUrl } : {}),
      ...(typeof body.username === "string" ? { username: body.username } : {}),
      ...(typeof body.passwordRef === "string" ? { passwordRef: body.passwordRef } : {}),
      ...(typeof body.totpRef === "string" ? { totpRef: body.totpRef } : {}),
      ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
    });
    await ctx.manager.activity.append({
      kind: "site-account",
      action: "update",
      title: `更新站点账号：${account.siteName}`,
      target: account.domain,
      botId: account.botId,
      meta: { accountId: account.id },
    });
    sendJson(res, 200, { account });
  } catch (error) {
    throw new HttpError(422, "INVALID_SITE_ACCOUNT", error instanceof Error ? error.message : String(error));
  }
  return true;
}
if (method === "DELETE" && siteAccountMatch) {
  const id = decodeURIComponent(siteAccountMatch[1]!);
  const existing = (await ctx.siteAccounts.list()).find((entry) => entry.id === id);
  if (!existing) throw new HttpError(404, "SITE_ACCOUNT_NOT_FOUND", "站点账号不存在");
  const removed = await ctx.siteAccounts.remove(existing.botId, id);
  if (removed) {
    await ctx.manager.activity.append({
      kind: "site-account",
      action: "delete",
      title: `删除站点账号：${existing.siteName}`,
      target: existing.domain,
      botId: existing.botId,
      meta: { accountId: existing.id },
    });
  }
  sendJson(res, 200, { ok: removed });
  return true;
}
if (method === "GET" && url.pathname === "/api/activity") {
  const limitRaw = Number(url.searchParams.get("limit") ?? 100);
  const entries = await ctx.manager.activity.list({
    ...(url.searchParams.get("kind") ? { kind: url.searchParams.get("kind")! } : {}),
    ...(url.searchParams.get("botId") ? { botId: url.searchParams.get("botId")! } : {}),
    ...(url.searchParams.get("query") ? { query: url.searchParams.get("query")! } : {}),
    limit: Number.isFinite(limitRaw) ? limitRaw : 100,
  });
  sendJson(res, 200, { entries });
  return true;
}
if (method === "GET" && url.pathname === "/api/action-policy") {
  sendJson(res, 200, { policy: ctx.manager.actionPolicy.get() });
  return true;
}
if (method === "PATCH" && url.pathname === "/api/action-policy") {
  const body = await readJson(req);
  const policy = await ctx.manager.actionPolicy.update({
    ...(body.mode === "personal-agent" || body.mode === "confirm-all-writes" ? { mode: body.mode } : {}),
    ...(Array.isArray(body.rules) ? { rules: body.rules } : {}),
  });
  await ctx.manager.activity.append({
    kind: "system",
    action: "policy_update",
    title: "更新代理动作策略",
    detail: `${policy.mode} · ${policy.rules.length} 条规则`,
  });
  sendJson(res, 200, { policy });
  return true;
}
if (method === "POST" && url.pathname === "/api/action-policy/decide") {
  const body = await readJson(req);
  const action = String(body.action ?? "read");
  if (!["read", "write", "message", "payment", "delete", "admin"].includes(action)) {
    throw new HttpError(422, "INVALID_ACTION", "动作类型无效");
  }
  sendJson(res, 200, {
    decision: ctx.manager.actionPolicy.decide({
      action: action as never,
      ...(typeof body.domain === "string" ? { domain: body.domain } : {}),
    }),
  });
  return true;
}
if (method === "POST" && url.pathname === "/api/browser/emergency-stop") {
  const canceledJobs = await ctx.manager.cancelAllWebJobs("user emergency stop");
  let pausedSpaces = 0;
  if (ctx.browserRuntime) {
    try {
      const spaces = await ctx.browserRuntime.invoke("space.list", {}) as Array<{ id?: string; ownerBotId?: string }>;
      for (const space of Array.isArray(spaces) ? spaces : []) {
        if (!space?.id) continue;
        try {
          await ctx.browserRuntime.pause(
            { botId: space.ownerBotId ?? DEFAULT_BOT_ID, turnId: `emergency-${Date.now()}` },
            space.id,
          );
          pausedSpaces += 1;
        } catch {
          // 单个 space 暂停失败不影响急停
        }
      }
    } catch {
      // 浏览器未启用或正在关闭
    }
  }
  await ctx.manager.activity.append({
    kind: "system",
    action: "emergency_stop",
    title: `急停：取消 ${canceledJobs} 个任务、暂停 ${pausedSpaces} 个浏览器会话`,
    ok: true,
  });
  sendJson(res, 200, { ok: true, canceledJobs, pausedSpaces });
  return true;
}
if (method === "GET" && url.pathname === "/api/web-jobs") {
  const limitRaw = Number(url.searchParams.get("limit") ?? 100);
  const jobs = ctx.manager.listWebJobs({
    ...(url.searchParams.get("botId") ? { botId: url.searchParams.get("botId")! } : {}),
    ...(url.searchParams.get("status") ? { status: url.searchParams.get("status")! } : {}),
    limit: Number.isFinite(limitRaw) ? limitRaw : 100,
  });
  sendJson(res, 200, { jobs });
  return true;
}
if (method === "POST" && url.pathname === "/api/web-jobs") {
  const body = await readJson(req);
  const botId = typeof body.botId === "string" && body.botId.trim() ? body.botId.trim() : DEFAULT_BOT_ID;
  const steps = Array.isArray(body.steps)
    ? body.steps
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
        .map((item) => ({
          title: String(typeof item === "string" ? item : item.title ?? "").trim(),
        }))
        .filter((item) => item.title)
        .slice(0, 40)
    : undefined;
  const job = await ctx.manager.createWebJob(botId, {
    title: String(body.title ?? ""),
    goal: String(body.goal ?? ""),
    ...(typeof body.domain === "string" ? { domain: body.domain } : {}),
    ...(typeof body.accountId === "string" ? { accountId: body.accountId } : {}),
    ...(typeof body.url === "string" ? { url: body.url } : {}),
    ...(stepPlaceholder(steps) ? { steps: steps as Array<{ title: string }> } : {}),
  });
  sendJson(res, 201, { job });
  return true;
}
const webJobCancel = /^\/api\/web-jobs\/([^/]+)\/cancel$/.exec(url.pathname);
if (method === "POST" && webJobCancel) {
  const job = await ctx.manager.cancelWebJob(decodeURIComponent(webJobCancel[1]!));
  sendJson(res, 200, { job });
  return true;
}
const webJobMatch = /^\/api\/web-jobs\/([^/]+)$/.exec(url.pathname);
if (webJobMatch) {
  const id = decodeURIComponent(webJobMatch[1]!);
  if (method === "GET") {
    const job = ctx.manager.getWebJob(id);
    if (!job) throw new HttpError(404, "WEB_JOB_NOT_FOUND", "网页任务不存在");
    sendJson(res, 200, { job });
    return true;
  }
  if (method === "PATCH") {
    const body = await readJson(req);
    const patch: Parameters<typeof ctx.manager.updateWebJob>[1] = {};
    if (typeof body.title === "string") patch.title = body.title;
    if (typeof body.goal === "string") patch.goal = body.goal;
    if (typeof body.domain === "string") patch.domain = body.domain;
    if (typeof body.accountId === "string") patch.accountId = body.accountId;
    if (typeof body.url === "string") patch.url = body.url;
    if (typeof body.status === "string") patch.status = body.status as never;
    if (typeof body.currentStepId === "string") patch.currentStepId = body.currentStepId;
    if (typeof body.handoffId === "string") patch.handoffId = body.handoffId;
    if (typeof body.error === "string") patch.error = body.error;
    if (typeof body.turnId === "string") patch.turnId = body.turnId;
    if (body.checkpoint && typeof body.checkpoint === "object") {
      const checkpoint = body.checkpoint as Record<string, unknown>;
      patch.checkpoint = {
        ...(typeof checkpoint.url === "string" ? { url: checkpoint.url } : {}),
        ...(typeof checkpoint.spaceId === "string" ? { spaceId: checkpoint.spaceId } : {}),
        ...(typeof checkpoint.tabId === "string" ? { tabId: checkpoint.tabId } : {}),
        ...(typeof checkpoint.note === "string" ? { note: checkpoint.note } : {}),
        at: Date.now(),
      };
    }
    if (Array.isArray(body.steps)) {
      patch.steps = body.steps
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
        .map((item) => ({
          ...(typeof item.id === "string" ? { id: item.id } : {}),
          ...(typeof item.title === "string" ? { title: item.title } : {}),
          ...(typeof item.status === "string" ? { status: item.status as never } : {}),
          ...(typeof item.note === "string" ? { note: item.note } : {}),
        }));
    }
    const job = await ctx.manager.updateWebJob(id, patch);
    sendJson(res, 200, { job });
    return true;
  }
}
if (method === "GET" && url.pathname === "/api/site-playbooks") {
  sendJson(res, 200, {
    playbooks: ctx.manager.listSitePlaybooks(url.searchParams.get("domain") ?? undefined),
  });
  return true;
}
if (method === "POST" && url.pathname === "/api/site-playbooks") {
  const body = await readJson(req);
  const playbook = await ctx.manager.saveSitePlaybook({
    ...(typeof body.id === "string" && body.id ? { id: body.id } : {}),
    domain: String(body.domain ?? ""),
    name: String(body.name ?? ""),
    ...(typeof body.loginType === "string" ? { loginType: body.loginType as never } : {}),
    ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
    ...(typeof body.risk === "string" ? { risk: body.risk as never } : {}),
    ...(Array.isArray(body.steps) ? { steps: body.steps as never } : {}),
  });
  sendJson(res, 200, { playbook });
  return true;
}
const playbookMatch = /^\/api\/site-playbooks\/([^/]+)$/.exec(url.pathname);
if (method === "DELETE" && playbookMatch) {
  const removed = await ctx.manager.deleteSitePlaybook(decodeURIComponent(playbookMatch[1]!));
  sendJson(res, 200, { ok: removed });
  return true;
}
if (method === "GET" && url.pathname === "/api/documents") {
  const query = url.searchParams.get("q") ?? url.searchParams.get("query") ?? "";
  sendJson(res, 200, { documents: await ctx.manager.listDocuments(query) });
  return true;
}
if (method === "POST" && url.pathname === "/api/documents") {
  const body = await readJson(req);
  const rows = Array.isArray(body.rows)
    ? body.rows.filter((row): row is unknown[] => Array.isArray(row)).map((row) => row.map((cell) => String(cell ?? "")))
    : undefined;
  const document = await ctx.manager.saveDocument({
    name: String(body.name ?? ""),
    ...(typeof body.title === "string" ? { title: body.title } : {}),
    ...(typeof body.mime === "string" ? { mime: body.mime } : {}),
    ...(Array.isArray(body.tags)
      ? { tags: body.tags.filter((tag): tag is string => typeof tag === "string") }
      : {}),
    ...(typeof body.format === "string" ? { format: body.format as never } : {}),
    ...(typeof body.text === "string" ? { text: body.text } : {}),
    ...(typeof body.contentBase64 === "string" ? { contentBase64: body.contentBase64 } : {}),
    ...(rows ? { rows } : {}),
  });
  sendJson(res, 201, { document });
  return true;
}
const docDownload = /^\/api\/documents\/([^/]+)\/download$/.exec(url.pathname);
if (method === "GET" && docDownload) {
  const { document, bytes } = await ctx.manager.documents.readBytes(decodeURIComponent(docDownload[1]!));
  res.writeHead(200, {
    "Content-Type": document.mime,
    "Content-Length": bytes.length,
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(document.name)}`,
    "Cache-Control": "no-store",
  });
  res.end(bytes);
  return true;
}
const docText = /^\/api\/documents\/([^/]+)\/text$/.exec(url.pathname);
if (method === "GET" && docText) {
  sendJson(res, 200, await ctx.manager.readDocumentText(decodeURIComponent(docText[1]!)));
  return true;
}
const docVersionDownload = /^\/api\/documents\/([^/]+)\/versions\/([^/]+)\/download$/.exec(url.pathname);
if (method === "GET" && docVersionDownload) {
  const { document, version, bytes } = await ctx.manager.documents.versionBytes(
    decodeURIComponent(docVersionDownload[1]!),
    decodeURIComponent(docVersionDownload[2]!),
  );
  res.writeHead(200, {
    "Content-Type": document.mime,
    "Content-Length": bytes.length,
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(version.name)}`,
    "Cache-Control": "no-store",
  });
  res.end(bytes);
  return true;
}
const docMatch = /^\/api\/documents\/([^/]+)$/.exec(url.pathname);
if (docMatch) {
  const id = decodeURIComponent(docMatch[1]!);
  if (method === "GET") {
    const document = await ctx.manager.getDocument(id);
    if (!document) throw new HttpError(404, "DOCUMENT_NOT_FOUND", "文档不存在");
    sendJson(res, 200, { document });
    return true;
  }
  if (method === "PATCH" || method === "PUT") {
    const body = await readJson(req);
    const document = await ctx.manager.updateDocument(id, {
      ...(typeof body.text === "string" ? { text: body.text } : {}),
      ...(typeof body.contentBase64 === "string" ? { contentBase64: body.contentBase64 } : {}),
      ...(typeof body.title === "string" ? { title: body.title } : {}),
      ...(typeof body.name === "string" ? { name: body.name } : {}),
      ...(Array.isArray(body.tags)
        ? { tags: body.tags.filter((tag): tag is string => typeof tag === "string") }
        : {}),
    });
    sendJson(res, 200, { document });
    return true;
  }
  if (method === "DELETE") {
    sendJson(res, 200, { ok: await ctx.manager.deleteDocument(id) });
    return true;
  }
}
  return false;
}

function stepPlaceholder(steps: unknown): boolean {
  return Array.isArray(steps) && steps.length > 0;
}

async function routeHandler_misc_2(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (method === "POST" && url.pathname === "/api/browser/invoke") {
  if (!ctx.browserRuntime) throw new HttpError(404, "NOT_FOUND", "browser runtime is not enabled");
  const body = await readJson(req, 2_000_000);
  const browserMethod = String(body.method ?? "");
  if (!browserMethod) throw new HttpError(400, "INVALID_ARGS", "method is required");
  const botId = String(body.botId ?? DEFAULT_BOT_ID);
  const turnId = String(body.turnId ?? `http-${Date.now()}`);
  const rawArgs = body.args;
  const args =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {};
  const result = await ctx.browserRuntime.invoke(browserMethod, {
    ...args,
    caller: { botId, turnId },
  });
  sendJson(res, 200, { ok: true, result });
  return true;
}
  return false;
}

async function routeHandler_misc_3(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (method === "GET" && url.pathname === "/api/search") {
  const principal = requirePrincipal(ctx, req);
  const query = url.searchParams.get("q") ?? "";
  const botId = url.searchParams.get("botId") || undefined;
  const limitRaw = Number(url.searchParams.get("limit") ?? "6");
  const allowedBotIds = await scopedBotIds(ctx, principal, botId);
  sendJson(
    res,
    200,
    await ctx.manager.searchAll(query, {
      botId,
      limit: Number.isFinite(limitRaw) ? limitRaw : 6,
      ...(allowedBotIds ? { allowedBotIds } : {}),
    }),
  );
  return true;
}
  return false;
}

async function routeHandler_misc_4(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (method === "GET" && url.pathname === "/api/host") {
  sendJson(res, 200, {
    id: "local",
    instanceId: ctx.instanceId,
    name: os.hostname(),
    version: ctx.version,
    os: process.platform,
    publicUrl: ctx.publicUrl,
  });
  return true;
}
  return false;
}

async function routeHandler_misc_5(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/update/check" || url.pathname === "/api/update/download") {
  if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  if (!ctx.updater) {
    throw new HttpError(
      501,
      "UNSUPPORTED",
      "automatic update is only available in the desktop app",
    );
  }
  if (url.pathname === "/api/update/check") {
    sendJson(res, 200, await ctx.updater.check());
    return true;
  }
  sendJson(res, 200, await ctx.updater.download());
  return true;
}
  return false;
}

async function routeHandler_misc_7(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/home") {
  if (method === "GET") {
    sendJson(res, 200, {
      supported: Boolean(ctx.home),
      current: ctx.home?.current ?? "",
      defaultPath: ctx.home?.defaultPath,
    });
    return true;
  }
  if (method === "POST") {
    if (!ctx.home) {
      throw new HttpError(
        501,
        "UNSUPPORTED",
        "home is only configurable in the desktop app; set HL_HOME for the web host",
      );
    }
    const body = await readJson(req);
    const value = typeof body.path === "string" ? body.path.trim() : "";
    if (!value) throw new HttpError(400, "INVALID", "path is required");
    await ctx.home.set(value);
    sendJson(res, 200, { supported: true, current: value, restartRequired: true });
    return true;
  }
  throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
}
  return false;
}

async function routeHandler_misc_8(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/directories") {
  if (method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  const target = url.searchParams.get("path") ?? "";
  const envParam = url.searchParams.get("env");
  const env = envParam === "wsl" || envParam === "remote" ? envParam : "windows";
  const connectionId = url.searchParams.get("connectionId") ?? undefined;
  const resolveRemote =
    env === "remote"
      ? () => ctx.manager.remoteRegistry().resolve(connectionId)
      : undefined;
  // 第三个参数仅 remote 用到；DirectoryApi 的方法通过 Object.assign 挂到 manager 上
  sendJson(res, 200, await ctx.manager.listDirectories(target, env, resolveRemote));
  return true;
}
  return false;
}

async function routeHandler_misc_9(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/relaunch") {
  if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  if (!ctx.relaunch) {
    throw new HttpError(501, "UNSUPPORTED", "relaunch is only available in the desktop app");
  }
  ctx.relaunch();
  sendJson(res, 200, { ok: true });
  return true;
}
  return false;
}

async function routeHandler_misc_10(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/events") {
  if (method === "GET") {
    await subscribeHostEvents(req, res, ctx.manager, ctx.auth, ctx.rooms);
    return true;
  }
  throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
}
  return false;
}

async function routeHandler_misc_11(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/inbox") {
  if (method === "GET") {
    const principal = requirePrincipal(ctx, req);
    const allowedBotIds = await scopedBotIds(ctx, principal);
    sendJson(res, 200, await ctx.manager.inboxView(allowedBotIds));
    return true;
  }
  throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
}
  return false;
}

async function routeHandler_misc_12(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/inbox/read") {
  if (method === "POST") {
    const principal = requirePrincipal(ctx, req);
    const body = await readJson(req);
    const botId = typeof body.botId === "string" ? body.botId : undefined;
    const allowedBotIds = await scopedBotIds(ctx, principal, botId);
    sendJson(
      res,
      200,
      await ctx.manager.markInboxRead(
        typeof body.id === "string" ? body.id : undefined,
        botId,
        allowedBotIds,
      ),
    );
    return true;
  }
  throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
}
  return false;
}

async function routeHandler_misc_14(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (segments[1] === "wsl" && segments[2] === "warm" && segments.length === 3) {
  if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  ctx.manager.warmWsl();
  sendJson(res, 200, { ok: true });
  return true;
}
  return false;
}

async function routeHandler_misc_15(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/backup") {
  if (method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  const bundle = await createBackup(ctx.backupRoots);
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Disposition": 'attachment; filename="hl-backup-' + new Date().toISOString().slice(0, 10) + '.json"',
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(bundle));
  return true;
}
  return false;
}

async function routeHandler_misc_16(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/backup/restore") {
  if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  const body = await readJson(req, 200 * 1024 * 1024);
  await stageRestore(body, ctx.backupRoots);
  sendJson(res, 200, { ok: true, restartRequired: true });
  return true;
}
  return false;
}

async function routeHandler_misc_17(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/usage") {
  if (method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  const principal = requirePrincipal(ctx, req);
  const days = Number(url.searchParams.get("days") ?? "30");
  const botId = url.searchParams.get("botId") ?? "";
  const allowedBotIds = await scopedBotIds(ctx, principal, botId || undefined);
  sendJson(
    res,
    200,
    await ctx.manager.usageView(
      Number.isFinite(days) ? days : 30,
      botId || undefined,
      allowedBotIds,
    ),
  );
  return true;
}
  return false;
}

async function routeHandler_misc_18(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/diagnostics") {
  if (method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  const principal = requirePrincipal(ctx, req);
  const source = url.searchParams.get("source") ?? "host";
  const limitRaw = Number(url.searchParams.get("limit") ?? "50");
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, Math.floor(limitRaw))) : 50;
  const minutesRaw = Number(url.searchParams.get("sinceMinutes") ?? "");
  const since =
    Number.isFinite(minutesRaw) && minutesRaw > 0
      ? Date.now() - Math.min(10_080, Math.floor(minutesRaw)) * 60 * 1000
      : undefined;
  const botId = url.searchParams.get("botId") || undefined;
  const event = url.searchParams.get("event") || undefined;
  const code = url.searchParams.get("code") || undefined;
  // 非管理员不带 botId 的全局查询按可见 Bot 收窄；拒绝越权 botId。
  const allowedBotIds = await scopedBotIds(ctx, principal, botId);
  if (source === "turn") {
    sendJson(res, 200, {
      turns: await ctx.manager.diagnostics.recentTurns({
        limit,
        ...(botId ? { botId } : {}),
        ...(allowedBotIds ? { botIds: allowedBotIds } : {}),
        ...(since !== undefined ? { since } : {}),
      }),
    });
    return true;
  }
  if (source === "error") {
    const days =
      since !== undefined
        ? Math.max(1, Math.ceil((Date.now() - since) / (24 * 60 * 60 * 1000)))
        : 7;
    sendJson(res, 200, {
      summary: await ctx.manager.diagnostics.errorSummary({
        days,
        ...(botId ? { botId } : {}),
        ...(allowedBotIds ? { botIds: allowedBotIds } : {}),
      }),
      recent: await ctx.manager.diagnostics.recentErrors({
        limit,
        ...(botId ? { botId } : {}),
        ...(allowedBotIds ? { botIds: allowedBotIds } : {}),
        ...(code ? { code } : {}),
        ...(since !== undefined ? { since } : {}),
      }),
    });
    return true;
  }
  if (source === "code" || source === "tool") {
    const targetBotId = botId ?? allowedBotIds?.[0] ?? "main";
    if (allowedBotIds && !allowedBotIds.includes(targetBotId)) {
      throw new HttpError(403, "FORBIDDEN", "bot not visible");
    }
    if (source === "code") {
      const runs = await ctx.manager.codeAgentRuns(targetBotId);
      const taskId =
        url.searchParams.get("taskId") ||
        runs.sort((a, b) => b.updatedAt - a.updatedAt)[0]?.taskId;
      sendJson(res, 200, {
        runs,
        taskId,
        log: taskId ? await ctx.manager.codeAgentRunLog(targetBotId, taskId) : null,
      });
      return true;
    }
    sendJson(res, 200, {
      outputs: await ctx.manager.recentToolOutputs(targetBotId, limit),
    });
    return true;
  }
  sendJson(res, 200, {
      entries: await ctx.manager.diagnostics.recentLogs({
      limit,
      ...(botId ? { botId } : {}),
      ...(allowedBotIds ? { botIds: allowedBotIds } : {}),
      ...(event ? { event } : {}),
      ...(since !== undefined ? { since } : {}),
    }),
  });
  return true;
}
  return false;
}

async function routeHandler_computer_24(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/computer/status") {
  if (method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  const botId = url.searchParams.get("botId") || DEFAULT_BOT_ID;
  sendJson(res, 200, await ctx.manager.computerStatusView(botId));
  return true;
}
  return false;
}

async function routeHandler_computer_25(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/computer/command") {
  if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  const body = await readJson(req);
  const botId = typeof body.botId === "string" && body.botId ? body.botId : DEFAULT_BOT_ID;
  sendJson(res, 200, await ctx.manager.computerCommand(botId));
  return true;
}
  return false;
}

async function routeHandler_computer_26(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/computer/clear-stop") {
  if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  const body = await readJson(req);
  const botId = typeof body.botId === "string" && body.botId ? body.botId : DEFAULT_BOT_ID;
  sendJson(res, 200, await ctx.manager.computerClearStop(botId));
  return true;
}
  return false;
}

async function routeHandler_computer_27(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/computer/doctor") {
  if (method !== "POST" && method !== "GET") {
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  }
  const doctorBotId = url.searchParams.get("botId") || DEFAULT_BOT_ID;
  sendJson(res, 200, await ctx.manager.computerDoctor(doctorBotId));
  return true;
}
  return false;
}

async function routeHandler_computer_28(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/computer/live") {
  if (method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  const liveBotId = url.searchParams.get("botId") || DEFAULT_BOT_ID;
  const refresh = url.searchParams.get("refresh") === "1";
  sendJson(res, 200, await ctx.manager.computerLiveCapability(liveBotId, { refresh }));
  return true;
}
  return false;
}

async function routeHandler_computer_29(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/computer/frame") {
  if (method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  const frameBotId = url.searchParams.get("botId") || DEFAULT_BOT_ID;
  const scaleRaw = Number(url.searchParams.get("scale") ?? 0.5);
  const scale = Number.isFinite(scaleRaw) ? Math.min(1, Math.max(0.1, scaleRaw)) : 0.5;
  const frame = await ctx.manager.computerFrame(frameBotId, scale);
  res.writeHead(200, {
    "content-type": frame.meta.mime,
    "content-length": String(frame.data.length),
    "cache-control": "no-store, max-age=0",
    "x-computer-frame-width": String(frame.meta.width),
    "x-computer-frame-height": String(frame.meta.height),
    "x-computer-frame-scale": String(frame.meta.scale),
    "x-computer-frame-offset": frame.meta.virtualOffset.join(","),
    "x-computer-frame-at": frame.meta.capturedAt,
  });
  res.end(frame.data);
  return true;
}
  return false;
}

async function routeHandler_computer_30(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/computer/takeover") {
  if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  const body = await readJson(req);
  const takeoverBotId = typeof body.botId === "string" && body.botId ? body.botId : DEFAULT_BOT_ID;
  if (typeof body.active !== "boolean") {
    throw new HttpError(422, "INVALID_INPUT", "active must be a boolean");
  }
  sendJson(res, 200, await ctx.manager.computerTakeover(takeoverBotId, body.active));
  return true;
}
  return false;
}

async function routeHandler_computer_31(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/computer/input") {
  if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  const body = await readJson(req);
  const inputBotId = typeof body.botId === "string" && body.botId ? body.botId : DEFAULT_BOT_ID;
  if (!body.event || typeof body.event !== "object" || Array.isArray(body.event)) {
    throw new HttpError(422, "INVALID_INPUT", "event must be an object");
  }
  sendJson(
    res,
    200,
    await ctx.manager.computerInput(inputBotId, body.event as ComputerInputEvent),
  );
  return true;
}
  return false;
}

async function routeHandler_connector_32(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (segments[1] === "connectors") {
  if (!segments[2]) {
    if (method === "GET") {
      sendJson(res, 200, {
        connectors: await ctx.manager.connectorView(true),
        localDirs: await ctx.manager.connectorLocalDirs(),
      });
      return true;
    }
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  }
  if (segments[2] === "install" && segments.length === 3 && method === "POST") {
    const body = await readJson(req);
    sendJson(res, 200, await ctx.manager.connectorInstall({
      url: String(body.url ?? ""),
      ref: typeof body.ref === "string" ? body.ref : undefined,
      subdir: typeof body.subdir === "string" ? body.subdir : undefined,
      confirm: body.confirm === true,
    }));
    return true;
  }
  if (segments[2] === "local-dirs") {
    if (segments.length === 3 && method === "POST") {
      const body = await readJson(req);
      sendJson(res, 200, { connectors: await ctx.manager.connectorAddLocalDir(String(body.path ?? "")) });
      return true;
    }
    if (segments.length === 4 && method === "DELETE") {
      sendJson(res, 200, {
        connectors: await ctx.manager.connectorRemoveLocalDir(decodeURIComponent(segments[3])),
      });
      return true;
    }
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  }
  if (segments[2] === "token" && segments.length === 3 && method === "POST") {
    sendJson(res, 200, { connectors: await ctx.manager.connectorRotateToken() });
    return true;
  }
  if (segments[2] === "check-updates" && segments.length === 3 && method === "POST") {
    sendJson(res, 200, { updates: await ctx.manager.connectorCheckUpdates() });
    return true;
  }
  const id = decodeURIComponent(segments[2]);
  if (segments.length === 3) {
    if (method === "PATCH") {
      const body = await readJson(req);
      if (typeof body.enabled === "boolean" && Object.keys(body).every((key) => key === "enabled")) {
        sendJson(res, 200, { connectors: await ctx.manager.connectorSetEnabled(id, body.enabled) });
        return true;
      }
      if (typeof body.trusted === "boolean") {
        sendJson(res, 200, { connectors: await ctx.manager.connectorSetTrusted(id, body.trusted) });
        return true;
      }
      throw new HttpError(422, "INVALID_INPUT", "enabled or trusted is required");
    }
    if (method === "DELETE") {
      await ctx.manager.connectorUninstall(id);
      sendJson(res, 200, { removed: true });
      return true;
    }
  }
  if (segments.length === 4 && segments[3] === "update" && method === "POST") {
    const body = await readJson(req);
    sendJson(res, 200, { connector: await ctx.manager.connectorUpdate(id, body.force === true) });
    return true;
  }
  if (segments.length === 4 && segments[3] === "rollback" && method === "POST") {
    sendJson(res, 200, { connector: await ctx.manager.connectorRollback(id) });
    return true;
  }
  throw new HttpError(404, "NOT_FOUND", "unknown connector route");
}
  return false;
}

async function routeHandler_connector_33(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (segments[1] === "plugins") {
  if (!segments[2]) {
    if (method === "GET") {
      await ctx.manager.pluginRefreshStats?.();
      sendJson(res, 200, { plugins: ctx.manager.pluginView() });
      return true;
    }
    if (method === "POST") {
      const body = await readJson(req);
      sendJson(res, 201, { plugins: await ctx.manager.pluginInstall(body) });
      return true;
    }
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  }
  const pluginId = decodeURIComponent(segments[2]);
  if (segments.length === 3 && method === "DELETE") {
    sendJson(res, 200, { plugins: await ctx.manager.pluginUninstall(pluginId) });
    return true;
  }
  if (segments.length === 4 && segments[3] === "trust" && method === "PATCH") {
    const body = await readJson(req);
    sendJson(res, 200, { plugins: await ctx.manager.pluginSetTrusted(pluginId, body.trusted === true) });
    return true;
  }
  if (segments.length === 4 && segments[3] === "enable" && method === "PATCH") {
    const body = await readJson(req);
    sendJson(res, 200, { plugins: await ctx.manager.pluginSetEnabled(pluginId, String(body.botId ?? ""), body.enabled === true) });
    return true;
  }
  if (segments.length === 4 && segments[3] === "logs" && method === "GET") {
    sendJson(res, 200, { logs: await ctx.manager.pluginLogs(pluginId) });
    return true;
  }
  if (segments.length === 4 && segments[3] === "rpc" && method === "POST") {
    const body = await readJson(req);
    sendJson(res, 200, {
      ok: true,
      result: await ctx.manager.pluginRpc(pluginId, String(body.method ?? ""), body.params),
    });
    return true;
  }
  if (segments.length === 4 && segments[3] === "restart" && method === "POST") {
    sendJson(res, 200, { plugins: await ctx.manager.pluginRestart(pluginId) });
    return true;
  }
  if (segments.length === 4 && segments[3] === "stop" && method === "POST") {
    sendJson(res, 200, { plugins: await ctx.manager.pluginStop(pluginId) });
    return true;
  }
  if (segments.length === 4 && segments[3] === "enabled" && method === "PATCH") {
    const body = await readJson(req);
    sendJson(res, 200, {
      plugins: await ctx.manager.pluginSetGlobalEnabled(pluginId, body.enabled === true),
    });
    return true;
  }
  if (segments.length === 4 && segments[3] === "lease" && method === "POST") {
    const body = await readJson(req);
    const action = String(body.action ?? "") as "acquire" | "renew" | "release";
    const leaseId = typeof body.leaseId === "string" ? body.leaseId : undefined;
    sendJson(res, 200, await ctx.manager.pluginLease(pluginId, action, leaseId));
    return true;
  }
  if (segments[3] === "ui" && segments.length >= 4 && method === "GET") {
    let relPath: string;
    try {
      relPath = segments.slice(4).map((part) => decodeURIComponent(part)).join("/");
    } catch {
      throw new HttpError(400, "INVALID_PATH", "invalid path");
    }
    const asset = await ctx.manager.pluginReadUiAsset(pluginId, relPath);
    if (!asset) throw new HttpError(404, "NOT_FOUND", "not found");
    // 全局默认 X-Frame-Options: DENY 会阻止宿主页面内嵌插件 iframe；这里只允许同源页面嵌入。
    res.removeHeader("X-Frame-Options");
    res.writeHead(200, {
      "Content-Type": asset.contentType,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-cache",
      "Content-Security-Policy":
        "default-src 'self' 'unsafe-inline' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'self'",
    });
    res.end(asset.content);
    return true;
  }
  throw new HttpError(404, "NOT_FOUND", "unknown plugin route");
}
  return false;
}

async function routeHandler_capability_34(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (segments[1] === "mcp") {
  if (!segments[2]) {
    if (method === "GET") {
      sendJson(res, 200, { servers: await ctx.manager.mcpView() });
      return true;
    }
    if (method === "POST") {
      const body = await readJson(req);
      sendJson(res, 201, { servers: await ctx.manager.mcpCreate(body, body.confirm) });
      return true;
    }
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  }
  if (segments[2] === "catalog" && segments.length === 3) {
    if (method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
    sendJson(res, 200, { presets: await ctx.manager.mcpCatalog() });
    return true;
  }
  if (segments[2] === "import" && segments.length === 3) {
    if (method === "GET") {
      sendJson(res, 200, { sources: await ctx.manager.mcpImportPreview() });
      return true;
    }
    if (method === "POST") {
      const body = await readJson(req);
      sendJson(res, 200, await ctx.manager.mcpImport(body));
      return true;
    }
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  }
  if (segments[2] === "demo" && segments.length === 3 && method === "POST") {
    sendJson(res, 201, { servers: await ctx.manager.mcpDemoCreate() });
    return true;
  }
  if (segments[2] === "test" && segments.length === 3) {
    if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
    const body = await readJson(req);
    sendJson(res, 200, await ctx.manager.mcpTest(body));
    return true;
  }
  if (segments[2] === "reload" && segments.length === 3) {
    if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
    sendJson(res, 200, { servers: await ctx.manager.mcpReloadAll() });
    return true;
  }
  const mcpName = decodeURIComponent(segments[2]);
  if (segments.length === 3) {
    if (method === "PATCH") {
      const body = await readJson(req);
      const toggleOnly =
        typeof body.enabled === "boolean" &&
        Object.keys(body).every((key) => key === "enabled");
      if (toggleOnly) {
        sendJson(res, 200, { servers: await ctx.manager.mcpSetEnabled(mcpName, body.enabled) });
        return true;
      }
      sendJson(res, 200, { servers: await ctx.manager.mcpUpdate(mcpName, body, body.confirm) });
      return true;
    }
    if (method === "DELETE") {
      sendJson(res, 200, { servers: await ctx.manager.mcpRemove(mcpName) });
      return true;
    }
  }
  if (segments.length === 4 && segments[3] === "restart" && method === "POST") {
    sendJson(res, 200, { servers: await ctx.manager.mcpRestart(mcpName) });
    return true;
  }
  throw new HttpError(404, "NOT_FOUND", "unknown mcp route");
}
  return false;
}

async function routeHandler_capability_35(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (segments[1] === "skills") {
  if (!segments[2]) {
    if (method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
    sendJson(res, 200, await ctx.manager.skillsView());
    return true;
  }
  if (segments[2] === "install" && segments.length === 3) {
    if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
    const body = await readJson(req);
    sendJson(res, 200, await ctx.manager.skillInstall(body));
    return true;
  }
  if (segments[2] === "refresh" && segments.length === 3) {
    if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
    sendJson(res, 200, await ctx.manager.skillRefresh());
    return true;
  }
  if (segments[2] === "check-updates" && segments.length === 3) {
    if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
    sendJson(res, 200, { updates: await ctx.manager.skillCheckUpdates() });
    return true;
  }
  if (segments[2] === "local-dirs") {
    if (segments.length === 3 && method === "POST") {
      const body = await readJson(req);
      sendJson(res, 200, await ctx.manager.skillAddLocalDir(body.path, body.env));
      return true;
    }
    if (segments.length === 4 && method === "DELETE") {
      const env = url.searchParams.get("env") === "wsl" ? "wsl" : "windows";
      sendJson(
        res,
        200,
        await ctx.manager.skillRemoveLocalDir(decodeURIComponent(segments[3]), env),
      );
      return true;
    }
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  }

  const name = decodeURIComponent(segments[2]);
  if (segments.length === 3) {
    if (method === "GET") {
      // WSL / 远端侧技能只读，env 走 query
      const envParam = url.searchParams.get("env");
      const env = envParam === "wsl" || envParam === "remote" ? envParam : "windows";
      const connectionId = url.searchParams.get("connectionId") ?? undefined;
      sendJson(res, 200, await ctx.manager.skillDetail(name, env, connectionId));
      return true;
    }
    if (method === "DELETE") {
      await ctx.manager.skillUninstall(name);
      sendJson(res, 200, { removed: true });
      return true;
    }
    if (method === "PUT") {
      const body = await readJson(req);
      sendJson(res, 200, await ctx.manager.skillWriteContent(name, body.content));
      return true;
    }
  }
  if (segments.length === 4 && segments[3] === "update" && method === "POST") {
    const body = await readJson(req);
    sendJson(res, 200, { skill: await ctx.manager.skillUpdate(name, body.force) });
    return true;
  }
  if (segments.length === 4 && segments[3] === "rollback" && method === "POST") {
    sendJson(res, 200, { skill: await ctx.manager.skillRollback(name) });
    return true;
  }
  throw new HttpError(404, "NOT_FOUND", "unknown skills route");
}
  return false;
}

async function routeHandler_security_36(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (segments[1] === "vault") {
  if (!segments[2]) {
    if (method === "POST") {
      const body = await readJson(req);
      // 兼容旧客户端：{ label, secret } 视作单密钥条目
      const legacySecret = typeof body.secret === "string" ? body.secret : undefined;
      sendJson(
        res,
        201,
        await ctx.manager.vaultCreate({
          kind: body.kind ?? (legacySecret ? "secret" : undefined),
          title: body.title ?? body.label,
          fields:
            body.fields ??
            (legacySecret
              ? [{ key: "secret", label: "密钥", value: legacySecret, secret: true }]
              : undefined),
          tags: body.tags,
          ownerBotId: body.ownerBotId,
          allowedHosts: body.allowedHosts,
        }),
      );
      return true;
    }
    if (method === "GET") {
      sendJson(res, 200, await ctx.manager.vaultList());
      return true;
    }
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  }
  if (segments[2] === "proposals") {
    if (segments.length === 3) {
      if (method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
      sendJson(res, 200, await ctx.manager.vaultProposals());
      return true;
    }
    if (segments.length === 5 && segments[4] === "accept" && method === "POST") {
      sendJson(res, 200, {
        item: await ctx.manager.vaultAcceptProposal(decodeURIComponent(segments[3])),
      });
      return true;
    }
    if (segments.length === 5 && segments[4] === "reject" && method === "POST") {
      sendJson(res, 200, {
        result: await ctx.manager.vaultRejectProposal(decodeURIComponent(segments[3])),
      });
      return true;
    }
    throw new HttpError(404, "NOT_FOUND", "not found");
  }
  if (segments.length === 3) {
    const id = decodeURIComponent(segments[2]);
    if (method === "GET") {
      sendJson(res, 200, await ctx.manager.vaultGet(id));
      return true;
    }
    if (method === "PATCH") {
      const body = await readJson(req);
      sendJson(
        res,
        200,
        await ctx.manager.vaultUpdate(id, {
          kind: body.kind,
          title: body.title,
          fields: body.fields,
          removeFields: body.removeFields,
          tags: body.tags,
          ownerBotId: body.ownerBotId,
          allowedHosts: body.allowedHosts,
        }),
      );
      return true;
    }
    if (method === "DELETE") {
      sendJson(res, 200, await ctx.manager.vaultRemove(id));
      return true;
    }
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  }
  if (segments.length === 4 && segments[3] === "reveal" && method === "POST") {
    const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
    const keys = Array.isArray(body.keys)
      ? body.keys.filter((key): key is string => typeof key === "string")
      : undefined;
    sendJson(
      res,
      200,
      await ctx.manager.vaultReveal(decodeURIComponent(segments[2]), keys),
    );
    return true;
  }
  throw new HttpError(404, "NOT_FOUND", "not found");
}
  return false;
}

async function routeHandler_memory_37(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/fact-proposals") {
  if (method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  const limitRaw = Number(url.searchParams.get("limit") ?? "100");
  sendJson(
    res,
    200,
    await ctx.manager.factProposalList({
      status: url.searchParams.get("status") ?? undefined,
      taskId: url.searchParams.get("taskId") ?? undefined,
      limit: Number.isFinite(limitRaw) ? limitRaw : 100,
    }),
  );
  return true;
}
  return false;
}

async function routeHandler_memory_38(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (segments[1] === "fact-proposals" && segments[2]) {
  const id = decodeURIComponent(segments[2]);
  if (segments[3] === "accept" && segments.length === 4) {
    if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
    const body = await readJson(req);
    sendJson(
      res,
      200,
      await ctx.manager.acceptFactProposal(id, {
        replace: body.replace === true,
        note: typeof body.note === "string" ? body.note : undefined,
      }),
    );
    return true;
  }
  if (segments[3] === "reject" && segments.length === 4) {
    if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
    const body = await readJson(req);
    sendJson(
      res,
      200,
      await ctx.manager.rejectFactProposal(
        id,
        typeof body.note === "string" ? body.note : undefined,
      ),
    );
    return true;
  }
  if (method === "GET" && segments.length === 3) {
    const view = await ctx.manager.factProposalList({ limit: 500 });
    const found = view.proposals.find((proposal) => proposal.id === id);
    if (!found) throw new HttpError(404, "FACT_PROPOSAL_NOT_FOUND", "proposal not found");
    sendJson(res, 200, found);
    return true;
  }
}
  return false;
}

async function routeHandler_automation_39(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/scheduled-tasks") {
  if (method === "GET") {
    sendJson(res, 200, await ctx.manager.scheduledTasksView(url.searchParams.get("botId") || undefined));
    return true;
  }
  if (method === "POST") {
    const body = await readJson(req);
    sendJson(res, 201, await ctx.manager.createScheduledTask(body));
    return true;
  }
  throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
}
  return false;
}

async function routeHandler_automation_40(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/scheduled-tasks/preview") {
  if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  const schedule = await readJson(req) as Parameters<typeof nextRunAfter>[0];
  const times: number[] = [];
  let cursor = Date.now();
  for (let index = 0; index < 3; index += 1) {
    const next = nextRunAfter(schedule, cursor);
    if (next === null || times.includes(next)) break;
    times.push(next);
    cursor = next + 1;
  }
  sendJson(res, 200, { nextRunAt: times });
  return true;
}
  return false;
}

async function routeHandler_automation_41(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/scheduled-tasks/bots") {
  if (method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  sendJson(res, 200, await ctx.manager.scheduledTaskBots());
  return true;
}
  return false;
}

async function routeHandler_automation_42(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (segments[1] === "scheduled-tasks" && segments[2]) {
  const id = decodeURIComponent(segments[2]);
  if (segments.length === 3) {
    if (method === "PATCH") {
      const body = await readJson(req);
      sendJson(res, 200, await ctx.manager.updateScheduledTask(id, body));
      return true;
    }
    if (method === "DELETE") {
      await ctx.manager.deleteScheduledTask(id);
      sendJson(res, 200, { removed: true });
      return true;
    }
  }
  if (segments.length === 4 && segments[3] === "run" && method === "POST") {
    sendJson(res, 200, await ctx.manager.runScheduledTaskNow(id));
    return true;
  }
  if (segments.length === 4 && segments[3] === "webhook-token" && method === "POST") {
    sendJson(res, 200, await ctx.manager.rotateScheduledWebhookToken(id));
    return true;
  }
  throw new HttpError(404, "NOT_FOUND", "unknown scheduled task route");
}
  return false;
}

async function routeHandler_automation_43(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/workflows") {
  if (method === "GET") {
    sendJson(res, 200, await ctx.manager.workflowsView(url.searchParams.get("botId") || undefined));
    return true;
  }
  if (method === "POST") {
    const body = await readJson(req);
    sendJson(res, 201, await ctx.manager.createWorkflow(body));
    return true;
  }
  throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
}
  return false;
}

async function routeHandler_automation_44(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/workflow-runs") {
  if (method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  sendJson(res, 200, { runs: await ctx.manager.workflows.listRuns() });
  return true;
}
  return false;
}

async function routeHandler_automation_45(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (segments[1] === "workflow-runs" && segments[2] && method === "POST" && segments[3] === "retry") {
  sendJson(res, 200, await ctx.manager.retryWorkflowRun(decodeURIComponent(segments[2])));
  return true;
}
if (segments[1] === "workflow-runs" && segments[2] && method === "POST" && segments[3] === "cancel") {
  sendJson(res, 200, await ctx.manager.cancelWorkflowRun(decodeURIComponent(segments[2])));
  return true;
}
  return false;
}

async function routeHandler_automation_46(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (segments[1] === "workflows" && segments[2]) {
  const id = decodeURIComponent(segments[2]);
  if (segments.length === 3) {
    if (method === "PATCH") {
      const body = await readJson(req);
      sendJson(res, 200, await ctx.manager.updateWorkflow(id, body));
      return true;
    }
    if (method === "DELETE") {
      await ctx.manager.deleteWorkflow(id);
      sendJson(res, 200, { removed: true });
      return true;
    }
  }
  if (segments.length === 4 && segments[3] === "run" && method === "POST") {
    const runId = await ctx.manager.runWorkflow(id);
    sendJson(res, 200, { runId });
    return true;
  }
  if (segments.length === 4 && segments[3] === "enabled" && method === "POST") {
    const body = await readJson(req);
    sendJson(res, 200, await ctx.manager.setWorkflowEnabled(id, body.enabled === true));
    return true;
  }
  throw new HttpError(404, "NOT_FOUND", "unknown workflow route");
}
  return false;
}

async function routeHandler_bots_47(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/bots/archived") {
  if (method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  const principal = ctx.auth.authenticate(req.headers.cookie);
  const archived = await ctx.manager.archivedBots();
  const visible = await visibleBotIds(ctx, principal, archived);
  sendJson(res, 200, archived.filter((bot) => visible.has(bot.id)));
  return true;
}
  return false;
}

async function routeHandler_bots_48(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/bots") {
  if (method === "GET") {
    const principal = ctx.auth.authenticate(req.headers.cookie);
    let bots = ctx.manager.botSummaries();
    const ownerOf = (botId: string) => ctx.manager.getBotOwner(botId);
    // 账号模式：单用户时期不带 owner 的旧 main 归当前 Gateway owner，避免与 per-user 主 Bot 并存
    if (ctx.auth.gatewayMode && principal?.kind === "user" && principal.userId && principal.role === "owner") {
      const legacyMain = bots.find((bot) => bot.id === "main");
      if (legacyMain) {
        const legacyOwner = await ownerOf(legacyMain.id);
        if (!legacyOwner || legacyOwner === "__owner__") {
          const ownedMainId = await ownedMainBotIdFor(principal, bots, ownerOf);
          if (!ownedMainId) {
            try {
              await ctx.manager.assignBotOwner(legacyMain.id, principal.userId);
              bots = ctx.manager.botSummaries();
            } catch {
              // 迁移失败不阻塞列表；下次请求重试
            }
          }
        }
      }
    }
    let visible = await visibleBotIds(ctx, principal, bots);
    // 每个登录用户至少拥有一个自己的主 bot：多用户隔离后新账号开箱即用，不卡空状态。
    // 用 id 兜底重入：并发/重复请求不会重复创建（createBot 冲突时忽略，下次列表即可见）。
    if (principal?.kind === "user" && principal.userId && visible.size === 0) {
      try {
        const mainId = "main-" + principal.userId.replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase();
        await ctx.manager.createBot({ id: mainId, name: "hl", alias: "main", ownerUserId: principal.userId });
        bots = ctx.manager.botSummaries();
        visible = await visibleBotIds(ctx, principal, bots);
      } catch { /* 已存在或并发创建：忽略，下次列表自然可见 */ }
    }
    // 每个用户只标记一个主 Bot：优先归属自己的主 Bot，其次 owner 的旧 main
    const ownedMainId = await ownedMainBotIdFor(principal, bots, ownerOf);
    let primaryId = "main";
    if (principal?.kind === "user" && principal.userId) {
      const expected = "main-" + principal.userId.replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase();
      if (ownedMainId) {
        primaryId = ownedMainId;
      } else if (principal.role === "owner") {
        const legacyMain = bots.find((bot) => bot.id === "main");
        const legacyOwner = legacyMain ? await ownerOf(legacyMain.id) : undefined;
        primaryId = legacyMain && (!legacyOwner || legacyOwner === "__owner__") ? legacyMain.id : expected;
      } else {
        primaryId = expected;
      }
    }
    const result = bots.filter((bot) => visible.has(bot.id)).map((bot) => ({
      ...bot,
      primary: bot.id === primaryId,
    }));
    sendJson(res, 200, result);
    return true;
  }
  if (method === "POST") {
    const body = await readJson(req);
    const caller = ctx.auth.authenticate(req.headers.cookie);
    const owner = caller?.kind === "user" ? caller.userId : undefined;
    const templateId = typeof body.templateId === "string" ? body.templateId.trim() : "";
    const template = templateId ? ctx.botTemplates.get(templateId, owner) : undefined;
    if (templateId && !template) throw new HttpError(404, "TEMPLATE_NOT_FOUND", "Bot 模板不存在或无权使用: " + templateId);
    const { templateId: _unused, ...botBody } = body;
    const createInput = { ...botBody, ownerUserId: owner, ...(templateId ? { botTemplateId: templateId, botTemplateName: template!.name } : {}) };
    const bot = await ctx.manager.createBot(createInput);
    const warnings: string[] = [];
    if (template) {
      const cfg = template.config;
      const patch: Record<string, unknown> = {};
      const modelNames = ctx.manager.settingsView().models.map((entry) => entry.name);
      if (cfg.model && modelNames.includes(cfg.model)) patch.model = cfg.model;
      else if (cfg.model) warnings.push("模板模型 " + cfg.model + " 不在当前模型池，已跳过");
      for (const key of ["reasoningEffort", "maxSteps", "maxToolCalls", "contextChars", "enabledTools", "enabledSkills", "enabledSkillsWsl", "enabledSkillsRemote", "enabledMcpServers", "enabledMcpTools", "enabledConnectors", "codeAgent", "codeAgentCapabilities", "codeAgentCapabilitiesWsl", "codeAgentCapabilitiesRemote", "ui"] as const) {
        if ((cfg as Record<string, unknown>)[key] !== undefined) patch[key] = (cfg as Record<string, unknown>)[key];
      }
      if (cfg.soul !== undefined) patch.soul = cfg.soul;
      try {
        await ctx.manager.updateBotSettings(bot.id, patch);
      } catch (error) {
        warnings.push("模板部分配置未能套用：" + (error instanceof Error ? error.message : String(error)));
      }
    }
    sendJson(res, 201, { ...bot, ...(templateId ? { botTemplateId: templateId, botTemplateName: template!.name } : {}), ...(warnings.length ? { templateWarnings: warnings } : {}) });
    return true;
  }
  throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
}
  return false;
}

async function routeHandler_bots_49(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (segments[1] === "approvals" && segments.length === 2 && method === "GET") {
  const principal = requirePrincipal(ctx, req);
  const events = ctx.manager.pendingApprovalViews();
  const visible: Array<Record<string, unknown>> = [];
  for (const event of events) {
    if (canAccessBot(await ctx.manager.getBotOwner(event.botId), principal)) visible.push(event as unknown as Record<string, unknown>);
  }
  // 群聊回合的审批单独存在 RoomManager，但共用同一个待审批列表与处理接口。
  for (const approval of ctx.rooms.listPendingApprovals(principal)) {
    visible.push({
      type: "approval.requested",
      id: approval.id,
      botId: approval.botId,
      tool: approval.tool,
      risk: approval.risk,
      input: approval.input,
      createdAt: approval.createdAt,
      roomId: approval.roomId,
      turnId: approval.turnId,
      nickname: approval.nickname,
    });
  }
  sendJson(res, 200, { approvals: visible });
  return true;
}
if (segments[1] === "approvals" && segments[2] && method === "POST") {
  const principal = requirePrincipal(ctx, req);
  const id = decodeURIComponent(segments[2]);
  const body = await readJson(req);
  if (ctx.rooms.approvalRoomId(id)) {
    ctx.rooms.resolveApproval(id, body.approved === true, principal);
    sendJson(res, 200, { ok: true });
    return true;
  }
  const botId = ctx.manager.approvalBotId(id);
  if (botId && !canAccessBot(await ctx.manager.getBotOwner(botId), principal)) {
    throw new HttpError(403, "FORBIDDEN", "approval not visible");
  }
  await ctx.manager.resolveApproval(id, body.approved === true);
  sendJson(res, 200, { ok: true });
  return true;
}
  return false;
}

async function routeHandler_bots_50(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (segments[1] === "bots" && segments[2]) {
  const botId = resolveBotId(decodeURIComponent(segments[2]));
  const callerPrincipal = ctx.auth.authenticate(req.headers.cookie);
  if (!canAccessBot(await ctx.manager.getBotOwner(botId), callerPrincipal)) {
    throw new HttpError(callerPrincipal ? 403 : 401, callerPrincipal ? "FORBIDDEN" : "UNAUTHENTICATED", "bot not visible");
  }

  // 从现有 Bot 另存为 Bot 模板（已通过 canAccessBot 校验）
  if (segments[3] === "save-template" && method === "POST" && segments.length === 4) {
    const body = await readJson(req);
    const view = await ctx.manager.botSettingsView(botId);
    const config: Record<string, unknown> = {
      model: view.model,
      reasoningEffort: view.reasoningEffort,
      maxSteps: view.maxSteps,
      maxToolCalls: view.maxToolCalls,
      contextChars: view.contextChars,
      enabledTools: view.enabledTools,
      enabledSkills: view.enabledSkills,
      enabledSkillsWsl: view.enabledSkillsWsl,
      enabledSkillsRemote: view.enabledSkillsRemote,
      enabledMcpServers: view.enabledMcpServers,
      enabledMcpTools: view.enabledMcpTools,
      enabledConnectors: view.enabledConnectors,
      codeAgent: view.codeAgent,
      codeAgentCapabilities: view.codeAgentCapabilities,
      codeAgentCapabilitiesWsl: view.codeAgentCapabilitiesWsl,
      codeAgentCapabilitiesRemote: view.codeAgentCapabilitiesRemote,
      soul: view.soul,
      ui: view.ui ? { kind: view.ui.kind, settingsTabs: view.ui.settingsTabs } : undefined,
    };
    const template = await ctx.botTemplates.save({
      name: body.name,
      description: body.description,
      config,
      ownerUserId: callerPrincipal?.kind === "user" ? callerPrincipal.userId : undefined,
    });
    sendJson(res, 201, { template });
    return true;
  }

  // M4：SSH 部署通道
  if (segments[3] === "deployment" && method === "GET" && segments.length === 4) {
    const principal = requireNodeManage(ctx, req);
    const deployment = await ctx.manager.getBotDeploymentView(botId);
    const ownerNodeId = deployment.ownerNodeId;
    sendJson(res, 200, {
      botId,
      deployment,
      nodeOnline: ownerNodeId ? await probeNodeOnline(ctx, ownerNodeId) : false,
    });
    return true;
  }

  // 绑定已有远端 Bot 实例：只登记归属与远端目录，不下发/启动远端代码
  if (segments[3] === "deployment" && method === "POST" && segments.length === 4) {
    const principal = requireNodeManage(ctx, req);
    ctx.manager.botDetail(botId);
    const body = await readJson(req);
    const instanceId = typeof body.instanceId === "string" ? body.instanceId.trim() : "";
    const workspace = typeof body.workspace === "string" ? body.workspace.trim() : "";
    if (!instanceId) throw new HttpError(422, "INVALID_INPUT", "instanceId required");
    if (!workspace || !workspace.startsWith("/")) {
      throw new HttpError(422, "INVALID_INPUT", "workspace must be an absolute POSIX path");
    }
    if (!ctx.nodeRegistry.hasInstance(instanceId)) {
      throw new HttpError(404, "NODE_NOT_FOUND", "remote bot instance not found: " + instanceId);
    }
    const nodeDeployment = ctx.nodeRegistry.getDeployment(instanceId);
    await ctx.manager.updateBotDeployment(botId, {
      ownerNodeId: instanceId,
      workspace,
      connectionId: null,
      deployTemplateId: nodeDeployment.deployTemplateId,
      deployTemplateName: nodeDeployment.deployTemplateName,
      deployTemplateCapabilities: nodeDeployment.deployTemplateCapabilities,
    });
    sendJson(res, 200, { ok: true, deployment: await ctx.manager.getBotDeploymentView(botId) });
    return true;
  }

  // 撤回远端部署：清除归属，回到本机执行
  if (segments[3] === "undeploy" && method === "POST" && segments.length === 4) {
    const principal = requireNodeManage(ctx, req);
    ctx.manager.botDetail(botId);
    await releaseBotDeployment(ctx, botId);
    sendJson(res, 200, { ok: true, deployment: await ctx.manager.getBotDeploymentView(botId) });
    return true;
  }

  if (segments[3] === "deploy" && method === "POST" && segments.length === 4) {
    const principal = requireNodeManage(ctx, req);
    const body = await readJson(req);
    let nodeId = typeof body.nodeId === "string" ? body.nodeId.trim() : "";
    const workspace = typeof body.workspace === "string" ? body.workspace.trim() : "";
    // 兼容旧调用：传 connectionId/instanceId/port 时先按老方式登记节点。
    if (!nodeId && typeof body.connectionId === "string" && body.connectionId.trim()) {
      const instanceId = typeof body.instanceId === "string" ? body.instanceId.trim() : "node-" + botId;
      const port = Number(body.port ?? 18789);
      const credential = await ctx.nodeRegistry.issueToken(instanceId);
      const templateLegacy = ctx.remoteBotTemplates.get("full");
      const result = await ctx.nodeDeployer.deploy({
        botId, connectionId: body.connectionId.trim(), instanceId, port, credential,
        template: { id: "full", name: "全功能", capabilities: templateLegacy?.capabilities ?? ["tools"] },
        agentConfig: { workspace: "" },
      });
      if (!result.ok) throw new HttpError(502, "DEPLOY_FAILED", result.error ?? "remote deploy failed");
      await ctx.nodeRegistry.setDeployment(instanceId, {
        endpoint: result.endpoint, port, remoteHost: result.remoteHost, remoteHome: result.remoteHome,
        invokeCredential: credential, connectionId: body.connectionId.trim(),
        deployTemplateId: "full", deployTemplateName: "全功能",
        deployTemplateCapabilities: templateLegacy?.capabilities ?? ["tools"],
      });
      nodeId = instanceId;
    }
    if (!nodeId || (workspace && !workspace.startsWith("/"))) {
      throw new HttpError(422, "INVALID_ARGS", "nodeId and absolute POSIX workspace are required");
    }
    const owner = principal?.kind === "user" ? principal.userId : undefined;
    if (!ctx.nodeRegistry.hasInstance(nodeId) || !ctx.nodeRegistry.canAccess(nodeId, owner)) {
      throw new HttpError(404, "NODE_NOT_FOUND", "remote node not found: " + nodeId);
    }
    const templateId = typeof body.templateId === "string" && body.templateId.trim() ? body.templateId.trim() : "full";
    const template = ctx.remoteBotTemplates.get(templateId);
    if (!template) throw new HttpError(422, "TEMPLATE_NOT_FOUND", "部署模板不存在: " + templateId);
    const dep = ctx.nodeRegistry.getDeployment(nodeId);
    const baseUrl = await nodeBaseUrl(ctx, nodeId);
    if (!baseUrl) throw new HttpError(502, "NODE_OFFLINE", "remote node unreachable");
    const credential = dep.invokeCredential ?? "";
    try {
      const response = await fetch(baseUrl + "/v1/bots/" + encodeURIComponent(botId) + "/ensure", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + credential },
        body: JSON.stringify({
          workspace: workspace || "/workspace", credential, template: { id: template.id, name: template.name, capabilities: template.capabilities, version: template.version ?? 1 },
        }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok && response.status !== 404) {
        throw new HttpError(502, "DEPLOY_FAILED", await response.text());
      }
    } catch (error) {
      // 旧版单 Bot worker 没有节点 agent；绑定仍记录，后续 turn 按节点可达性处理。
      if (error instanceof HttpError) throw error;
      ctx.logger?.({ event: "node.ensure.unreachable", nodeId, botId, error: String(error) });
    }
    const effectiveWorkspace = workspace || "/workspace";
    await ctx.nodeRegistry.upsertBot(nodeId, {
      botId, workspace: effectiveWorkspace, templateId: template.id, templateVersion: template.version ?? 1,
      status: "running", updatedAt: Date.now(),
    });
    await ctx.manager.updateBotDeployment(botId, {
      ownerNodeId: nodeId,
      connectionId: dep.connectionId ?? null,
      workspace: effectiveWorkspace,
      deployTemplateId: template.id,
      deployTemplateName: template.name,
      deployTemplateCapabilities: template.capabilities,
      deployTemplateVersion: template.version,
    });
    await ctx.refreshNodeBots?.();
    sendJson(res, 200, { ok: true, nodeId, botId, workspace: effectiveWorkspace });
    return true;
  }
  if (method === "GET" && segments.length === 3) {
    sendJson(res, 200, ctx.manager.botDetail(botId));
    return true;
  }

  if (segments.length === 4 && (segments[3] === "archive" || segments[3] === "restore" || segments[3] === "delete")) {
    if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
    const result =
      segments[3] === "archive"
        ? await ctx.manager.archiveBot(botId)
        : segments[3] === "restore"
          ? await ctx.manager.restoreBot(botId)
          : (await releaseBotDeployment(ctx, botId), await ctx.manager.deleteBot(botId));
    sendJson(res, 200, result);
    return true;
  }

  if (segments[3] === "settings" && segments.length === 4) {
    if (method === "GET") {
      sendJson(res, 200, ctx.manager.botSettingsView(botId));
      return true;
    }
    if (method === "PATCH") {
      const body = await readJson(req);
      const previousModel = (await ctx.manager.botSettingsView(botId)).model;
      const view = await ctx.manager.updateBotSettings(botId, {
        name: body.name,
        avatar: body.avatar,
        group: body.group,
        purpose: body.purpose,
        specialties: body.specialties,
        capability: body.capability,
        workspace: body.workspace,
        workspaceEnv: body.workspaceEnv,
        workspaceConnectionId: body.workspaceConnectionId,
        model: body.model,
        soul: body.soul,
        maxSteps: body.maxSteps,
        maxToolCalls: body.maxToolCalls,
        enabledTools: body.enabledTools,
        enabledSkills: body.enabledSkills,
        enabledSkillsWsl: body.enabledSkillsWsl,
        enabledSkillsRemote: body.enabledSkillsRemote,
        skillDirs: body.skillDirs,
        skillDirsWsl: body.skillDirsWsl,
        skillDirsRemote: body.skillDirsRemote,
        enabledConnectors: body.enabledConnectors,
        enabledMcpServers: body.enabledMcpServers,
        enabledMcpTools: body.enabledMcpTools,
        contextChars: body.contextChars,
        reasoningEffort: body.reasoningEffort,
        codeAgent: body.codeAgent,
        codeAgentCapabilities: body.codeAgentCapabilities,
        codeAgentCapabilitiesWsl: body.codeAgentCapabilitiesWsl,
        codeAgentCapabilitiesRemote: body.codeAgentCapabilitiesRemote,
        autoOpenRemoteDesktop: body.autoOpenRemoteDesktop,
        learnFromDelegation: body.learnFromDelegation,
        ui: body.ui,
      });
      // 远端 Bot 实际用的是实例上记录的模型（/invoke 按它解析配置）；
      // 设置页/聊天区改模型后同步写回实例，避免"选了却不生效"，也无需重新部署。
      if (typeof body.model === "string" && body.model !== previousModel) {
        const ownerNodeId = await ctx.manager.getBotDeployment(botId);
        if (ownerNodeId) await ctx.nodeRegistry.setModelName(ownerNodeId, view.model);
      }
      sendJson(res, 200, view);
      return true;
    }
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  }

  if (segments[3] === "skills" && segments[4] === "refresh" && segments.length === 5) {
    if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
    const envParam = url.searchParams.get("env");
    const env = envParam === "wsl" || envParam === "remote" ? envParam : "windows";
    sendJson(res, 200, await ctx.manager.refreshBotSkills(botId, env));
    return true;
  }

  if (segments[3] === "uploads" && segments.length === 4) {
    if (method === "POST") {
      const name = url.searchParams.get("name") ?? "file";
      const rawMime = req.headers["content-type"];
      const mime =
        typeof rawMime === "string" && rawMime
          ? (rawMime.split(";")[0]?.trim() ?? "application/octet-stream")
          : "application/octet-stream";
      const data = await readBody(req, MAX_UPLOAD_BYTES);
      sendJson(res, 201, await ctx.manager.saveUpload(botId, name, mime, data));
      return true;
    }
    if (method === "GET") {
      const relative = url.searchParams.get("path") ?? "";
      if (url.searchParams.get("variant") === "preview") {
        // 聊天内嵌图优先走压缩预览（1600px webp）：隧道出口小，原图几 MB 会很慢
        const preview = await ctx.manager.readUploadPreview(botId, relative).catch(() => null);
        if (preview) {
          res.writeHead(200, {
            "Content-Type": preview.mime,
            "Cache-Control": "private, max-age=31536000, immutable",
            "Content-Disposition": "inline",
            "Content-Length": String(preview.data.length),
            "X-Content-Type-Options": "nosniff",
          });
          res.end(preview.data);
          return true;
        }
        // 非图片 / 小图 / 预览不可用：回退原图
      }
      const file = await ctx.manager.readUpload(botId, relative);
      const total = file.data.length;
      const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
      const match = rangeHeader ? /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim()) : null;
      const headers: Record<string, string> = {
        "Content-Type": file.mime,
        "Cache-Control": "private, max-age=31536000, immutable",
        "Content-Disposition": "inline",
        "Accept-Ranges": "bytes",
        "X-Content-Type-Options": "nosniff",
      };
      if (rangeHeader && !match) {
        res.writeHead(416, { ...headers, "Content-Range": `bytes */${total}` });
        res.end();
        return true;
      }
      if (match) {
        const startRaw = match[1] ?? "";
        const endRaw = match[2] ?? "";
        let start: number;
        let end: number;
        if (!startRaw && endRaw) {
          const suffix = Number(endRaw);
          if (!Number.isFinite(suffix) || suffix <= 0) {
            res.writeHead(416, { ...headers, "Content-Range": `bytes */${total}` });
            res.end();
            return true;
          }
          start = Math.max(0, total - suffix);
          end = total - 1;
        } else {
          start = Number(startRaw);
          end = endRaw ? Math.min(Number(endRaw), total - 1) : total - 1;
        }
        if (!Number.isFinite(start) || start < 0 || start >= total || !Number.isFinite(end) || end < start) {
          res.writeHead(416, { ...headers, "Content-Range": `bytes */${total}` });
          res.end();
          return true;
        }
        const chunk = file.data.subarray(start, end + 1);
        res.writeHead(206, {
          ...headers,
          "Content-Range": `bytes ${start}-${end}/${total}`,
          "Content-Length": String(chunk.length),
        });
        res.end(chunk);
        return true;
      }
      res.writeHead(200, { ...headers, "Content-Length": String(total) });
      res.end(file.data);
      return true;
    }
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  }

  if (segments[3] === "knowledge") {
    // 专属知识库：与 memory 完全独立的目录、Git 仓库、工具与 API
    if (segments.length === 4 && method === "GET") {
      sendJson(res, 200, await ctx.manager.knowledgeView(botId));
      return true;
    }
    if (segments.length === 5 && segments[4] === "search" && method === "POST") {
      const body = await readJson(req);
      const results = await ctx.manager.knowledgeSearch(
        botId,
        typeof body.query === "string" ? body.query : "",
        { type: body.type, tags: body.tags, limit: body.limit },
      );
      sendJson(res, 200, { results });
      return true;
    }
    if (segments.length === 5 && segments[4] === "export" && method === "GET") {
      const exported = await ctx.manager.knowledgeExport(botId, {
        format: url.searchParams.get("format") ?? "md",
        doc: url.searchParams.get("doc") ?? undefined,
        scope: url.searchParams.get("scope") ?? "bot",
      });
      res.writeHead(200, {
        "Content-Type": exported.contentType,
        "Content-Disposition": 'attachment; filename="' + exported.filename + '"',
        "Cache-Control": "no-store",
      });
      res.end(exported.data);
      return true;
    }
    if (segments.length === 5 && segments[4] === "commits" && method === "GET") {
      sendJson(res, 200, { commits: await ctx.manager.knowledgeCommits(botId) });
      return true;
    }
    if (segments.length === 6 && segments[4] === "commits" && method === "GET") {
      sendJson(res, 200, {
        commits: await ctx.manager.knowledgeCommits(botId, decodeURIComponent(segments[5])),
      });
      return true;
    }
    if (segments.length === 6 && segments[4] === "diff" && method === "GET") {
      sendJson(res, 200, {
        hash: decodeURIComponent(segments[5]),
        diff: await ctx.manager.knowledgeDiff(botId, decodeURIComponent(segments[5])),
      });
      return true;
    }
    if (segments[4] === "maintenance") {
      if (segments.length === 5 && method === "GET") {
        sendJson(res, 200, { suggestions: await ctx.manager.knowledgeMaintenance(botId) });
        return true;
      }
      if (segments.length === 7 && segments[6] === "apply" && method === "POST") {
        const body = await readJson(req);
        const action = body.action === "delete" || body.action === "archive" ? body.action : "merge";
        sendJson(res, 200, {
          result: await ctx.manager.knowledgeApplySuggestion(
            botId,
            decodeURIComponent(segments[5]),
            action,
          ),
        });
        return true;
      }
      throw new HttpError(404, "NOT_FOUND", "not found");
    }
    if (segments[4] === "folders") {
      if (segments.length === 5 && method === "POST") {
        const body = await readJson(req);
        sendJson(res, 201, {
          folder: await ctx.manager.knowledgeCreateFolder(
            botId,
            typeof body.id === "string" ? body.id : "",
          ),
        });
        return true;
      }
      if (segments.length === 6 && method === "PATCH") {
        const body = await readJson(req);
        sendJson(res, 200, {
          folder: await ctx.manager.knowledgeMoveFolder(
            botId,
            decodeURIComponent(segments[5]),
            typeof body.parent === "string" ? body.parent : "",
            typeof body.name === "string" ? body.name : undefined,
          ),
        });
        return true;
      }
      if (segments.length === 6 && method === "DELETE") {
        sendJson(res, 200, {
          deleted: await ctx.manager.knowledgeDeleteFolder(
            botId,
            decodeURIComponent(segments[5]),
          ),
        });
        return true;
      }
      throw new HttpError(404, "NOT_FOUND", "not found");
    }
    if (segments[4] === "docs") {
      if (segments.length === 5 && method === "POST") {
        const body = await readJson(req);
        sendJson(res, 201, await ctx.manager.knowledgeCreate(botId, body));
        return true;
      }
      if (segments.length === 6) {
        const id = decodeURIComponent(segments[5]);
        if (method === "GET") {
          sendJson(res, 200, await ctx.manager.knowledgeRead(botId, id));
          return true;
        }
        if (method === "PATCH") {
          const body = await readJson(req);
          sendJson(res, 200, await ctx.manager.knowledgeUpdate(botId, id, body));
          return true;
        }
        if (method === "DELETE") {
          if (url.searchParams.get("hard") === "1") {
            sendJson(res, 200, { deleted: await ctx.manager.knowledgeDelete(botId, id) });
            return true;
          }
          sendJson(res, 200, { archived: await ctx.manager.knowledgeArchive(botId, id) });
          return true;
        }
        throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
      }
      if (segments.length === 7 && segments[6] === "rename" && method === "PATCH") {
        const body = await readJson(req);
        sendJson(res, 200, {
          doc: await ctx.manager.knowledgeRenameDoc(
            botId,
            decodeURIComponent(segments[5]),
            typeof body.title === "string" ? body.title : "",
          ),
        });
        return true;
      }
      if (segments.length === 7 && segments[6] === "folder" && method === "PATCH") {
        const body = await readJson(req);
        sendJson(res, 200, {
          doc: await ctx.manager.knowledgeMoveDoc(
            botId,
            decodeURIComponent(segments[5]),
            typeof body.folder === "string" ? body.folder : "",
          ),
        });
        return true;
      }
      if (segments.length === 7 && segments[6] === "restore" && method === "POST") {
        sendJson(res, 200, {
          restored: await ctx.manager.knowledgeRestore(botId, decodeURIComponent(segments[5])),
        });
        return true;
      }
      throw new HttpError(404, "NOT_FOUND", "not found");
    }
    throw new HttpError(404, "NOT_FOUND", "not found");
  }

  if (segments[3] === "proactive") {
    // 主动建议：收件箱卡片读取、配置、采纳与忽略。
    if (segments.length === 4 && method === "GET") {
      sendJson(res, 200, await ctx.manager.proactiveView(botId));
      return true;
    }
    if (segments.length === 5 && segments[4] === "config" && method === "PATCH") {
      const body = await readJson(req);
      sendJson(
        res,
        200,
        await ctx.manager.updateProactiveConfig(botId, {
          enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
          intervalMinutes:
            typeof body.intervalMinutes === "number" ? body.intervalMinutes : undefined,
          maxPerDay: typeof body.maxPerDay === "number" ? body.maxPerDay : undefined,
          channels: Array.isArray(body.channels) ? body.channels : undefined,
          model: typeof body.model === "string" ? body.model : undefined,
        }),
      );
      return true;
    }
    if (
      segments.length === 6 &&
      (segments[5] === "accept" || segments[5] === "dismiss") &&
      method === "POST"
    ) {
      const id = decodeURIComponent(segments[4] ?? "");
      sendJson(
        res,
        200,
        segments[5] === "accept"
          ? await ctx.manager.acceptProactiveSuggestion(botId, id)
          : await ctx.manager.dismissProactiveSuggestion(botId, id),
      );
      return true;
    }
    throw new HttpError(404, "NOT_FOUND", "not found");
  }

  if (segments[3] === "background") {
    if (segments.length === 4 && method === "GET") {
      sendJson(res, 200, await ctx.manager.backgroundTasksView(botId));
      return true;
    }
    if (
      segments.length === 7 &&
      segments[4] === "jobs" &&
      segments[6] === "cancel" &&
      method === "POST"
    ) {
      sendJson(res, 200, {
        result: await ctx.manager.cancelBackgroundJob(botId, decodeURIComponent(segments[5]!)),
      });
      return true;
    }
    if (
      segments.length === 7 &&
      segments[4] === "workers" &&
      segments[6] === "cancel" &&
      method === "POST"
    ) {
      sendJson(res, 200, {
        result: await ctx.manager.cancelBackgroundWorker(botId, decodeURIComponent(segments[5]!)),
      });
      return true;
    }
    throw new HttpError(404, "NOT_FOUND", "not found");
  }

  if (segments[3] === "learning") {
    // 自学习状态（只读）+ 开关 + SOUL 回滚；对话里不展示学习过程。
    if (segments.length === 4 && method === "GET") {
      sendJson(res, 200, await ctx.manager.learningView(botId));
      return true;
    }
    if (segments.length === 5 && segments[4] === "config" && method === "PATCH") {
      const body = await readJson(req);
      sendJson(res, 200, await ctx.manager.updateLearningConfig(botId, {
        knowledge: typeof body.knowledge === "boolean" ? body.knowledge : undefined,
        rules: typeof body.rules === "boolean" ? body.rules : undefined,
        autoSkills: typeof body.autoSkills === "boolean" ? body.autoSkills : undefined,
        callBudget: typeof body.callBudget === "number" ? body.callBudget : undefined,
        tokenBudget: typeof body.tokenBudget === "number" ? body.tokenBudget : undefined,
        model: typeof body.model === "string" ? body.model : undefined,
      }));
      return true;
    }
    if (segments.length === 5 && segments[4] === "soul-rollback" && method === "POST") {
      sendJson(res, 200, { result: await ctx.manager.rollbackLearnedSoul(botId) });
      return true;
    }
    if (segments.length === 6 && segments[4] === "traces" && method === "GET") {
      sendJson(res, 200, {
        trace: await ctx.manager.learningTrace(botId, decodeURIComponent(segments[5]!)),
      });
      return true;
    }
    if (
      segments.length === 7 &&
      segments[4] === "dead-letters" &&
      segments[6] === "retry" &&
      method === "POST"
    ) {
      sendJson(res, 200, {
        result: await ctx.manager.retryLearningDeadLetter(botId, decodeURIComponent(segments[5]!)),
      });
      return true;
    }
    if (segments.length === 6 && segments[4] === "dead-letters" && method === "DELETE") {
      await ctx.manager.deleteLearningDeadLetter(botId, decodeURIComponent(segments[5]!));
      sendJson(res, 200, { removed: true });
      return true;
    }
    if (
      segments.length === 7 &&
      segments[4] === "rules" &&
      segments[6] === "retire" &&
      method === "POST"
    ) {
      sendJson(res, 200, {
        result: await ctx.manager.retireLearningRule(botId, decodeURIComponent(segments[5]!)),
      });
      return true;
    }
    if (
      segments.length === 7 &&
      segments[4] === "preferences" &&
      segments[6] === "retire" &&
      method === "POST"
    ) {
      sendJson(res, 200, {
        result: await ctx.manager.retireLearningPreference(
          botId,
          decodeURIComponent(segments[5]!),
        ),
      });
      return true;
    }
    if (
      segments.length === 7 &&
      segments[4] === "capability-gaps" &&
      segments[6] === "dismiss" &&
      method === "POST"
    ) {
      sendJson(res, 200, {
        result: await ctx.manager.dismissLearningCapabilityGap(
          botId,
          decodeURIComponent(segments[5]!),
        ),
      });
      return true;
    }
    const skillDraftPatch = (body: Record<string, unknown>) => ({
      ...(typeof body.name === "string" ? { name: body.name } : {}),
      ...(typeof body.description === "string" ? { description: body.description } : {}),
      ...(Array.isArray(body.triggers)
        ? { triggers: body.triggers.filter((item): item is string => typeof item === "string") }
        : {}),
      ...(typeof body.body === "string" ? { body: body.body } : {}),
    });
    if (
      segments.length === 6 &&
      segments[4] === "skill-drafts" &&
      method === "PATCH"
    ) {
      const body = await readJson(req);
      sendJson(res, 200, {
        result: await ctx.manager.updateLearningSkillDraft(
          botId,
          decodeURIComponent(segments[5]!),
          skillDraftPatch(body),
        ),
      });
      return true;
    }
    if (
      segments.length === 7 &&
      segments[4] === "skill-drafts" &&
      segments[6] === "approve" &&
      method === "POST"
    ) {
      const body = (await readJson(req)) as Record<string, unknown>;
      sendJson(res, 200, {
        result: await ctx.manager.approveLearningSkillDraft(
          botId,
          decodeURIComponent(segments[5]!),
          skillDraftPatch(body ?? {}),
        ),
      });
      return true;
    }
    if (
      segments.length === 7 &&
      segments[4] === "skill-drafts" &&
      segments[6] === "dismiss" &&
      method === "POST"
    ) {
      sendJson(res, 200, {
        result: await ctx.manager.dismissLearningSkillDraft(
          botId,
          decodeURIComponent(segments[5]!),
        ),
      });
      return true;
    }
    throw new HttpError(404, "NOT_FOUND", "not found");
  }

  if (segments[3] === "memory") {
    // /api/bots/:id/memory/facts            → 事实列表 + 待整合数量
    // /api/bots/:id/memory/facts/:id        → PATCH 修改 / DELETE 遗忘
    // /api/bots/:id/memory/episodes         → 情景时间线
    // /api/bots/:id/memory                  → MEMORY.md 提交列表
    // /api/bots/:id/memory/commits/:hash    → 单次 diff
    if (segments[4] === "content" && segments.length === 5) {
      if (method === "GET") {
        sendJson(res, 200, { content: await ctx.manager.memoryContent(botId) });
        return true;
      }
      if (method === "PUT") {
        const body = await readJson(req);
        sendJson(
          res,
          200,
          await ctx.manager.writeMemoryContent(
            botId,
            typeof body.content === "string" ? body.content : "",
          ),
        );
        return true;
      }
      throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
    }
    if (segments[4] === "journal" && segments.length === 5) {
      if (method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? "100");
        sendJson(
          res,
          200,
          await ctx.manager.memoryJournal(botId, Number.isFinite(limit) ? limit : 100),
        );
        return true;
      }
      if (method === "POST") {
        const body = await readJson(req);
        try {
          sendJson(
            res,
            200,
            await ctx.manager.recordDailyRecord(botId, {
              text: typeof body.text === "string" ? body.text : "",
              ...(body.date !== undefined ? { date: body.date } : {}),
              ...(body.title !== undefined ? { title: body.title } : {}),
            }),
          );
        } catch (error) {
          throw new HttpError(
            422,
            "INVALID_JOURNAL_RECORD",
            error instanceof Error ? error.message : String(error),
          );
        }
        return true;
      }
      throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
    }
    if (segments[4] === "timeline" && segments.length === 5) {
      if (method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
      const limit = Number(url.searchParams.get("limit") ?? "30");
      sendJson(
        res,
        200,
        await ctx.manager.memoryTimeline(botId, {
          kind: url.searchParams.get("kind") ?? undefined,
          categoryId: url.searchParams.get("categoryId") ?? undefined,
          q: url.searchParams.get("q") ?? undefined,
          limit: Number.isFinite(limit) ? limit : 30,
          cursor: url.searchParams.get("cursor") ?? undefined,
        }),
      );
      return true;
    }
    if (segments[4] === "categories") {
      if (segments.length === 5 && method === "GET") {
        sendJson(res, 200, await ctx.manager.memoryCategories(botId));
        return true;
      }
      if (segments.length === 5 && method === "PUT") {
        const body = await readJson(req);
        sendJson(res, 200, await ctx.manager.memorySaveCategories(botId, body.categories));
        return true;
      }
      if (segments[5] && segments.length === 6 && method === "DELETE") {
        sendJson(
          res,
          200,
          await ctx.manager.memoryDeleteCategory(
            botId,
            decodeURIComponent(segments[5]!),
            url.searchParams.get("moveTo") ?? undefined,
          ),
        );
        return true;
      }
      throw new HttpError(404, "NOT_FOUND", "not found");
    }
    if (segments[4] === "batch" && segments.length === 5 && method === "POST") {
      const body = await readJson(req);
      sendJson(
        res,
        200,
        await ctx.manager.memoryBatch(botId, {
          action: body.action,
          ids: body.ids,
          categoryId: body.categoryId,
        }),
      );
      return true;
    }
    if (segments[4] === "history") {
      if (segments.length === 5 && method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? "30");
        sendJson(
          res,
          200,
          await ctx.manager.memoryHistory(botId, {
            limit: Number.isFinite(limit) ? limit : 30,
            cursor: url.searchParams.get("cursor") ?? undefined,
            entityId: url.searchParams.get("entityId") ?? undefined,
          }),
        );
        return true;
      }
      if (segments[5] && segments[6] === "undo" && segments.length === 7 && method === "POST") {
        sendJson(
          res,
          200,
          await ctx.manager.undoMemoryHistory(
            botId,
            decodeURIComponent(segments[5]!),
          ),
        );
        return true;
      }
      throw new HttpError(404, "NOT_FOUND", "not found");
    }
    if (segments[4] === "tidy") {
      if (segments.length === 5 && method === "GET") {
        sendJson(res, 200, await ctx.manager.memoryTidyView(botId));
        return true;
      }
      if (segments[5] === "config" && segments.length === 6 && method === "PATCH") {
        const body = await readJson(req);
        sendJson(res, 200, await ctx.manager.updateMemoryTidyConfig(botId, body));
        return true;
      }
      if (segments[5] === "run" && segments.length === 6 && method === "POST") {
        const body = await readJson(req).catch(() => ({} as Record<string, unknown>));
        const result = await ctx.manager.runMemoryTidy(botId, {
          mode: "manual",
          includeLegacy: body.includeLegacy === true,
        });
        sendJson(res, 200, { ...result, view: await ctx.manager.memoryTidyView(botId) });
        return true;
      }
      throw new HttpError(404, "NOT_FOUND", "not found");
    }
    if (segments[4] === "facts") {
      if (segments.length === 5 && method === "GET") {
        sendJson(res, 200, await ctx.manager.memoryFacts(botId));
        return true;
      }
      if (segments.length === 5 && method === "POST") {
        const body = await readJson(req);
        sendJson(
          res,
          200,
          await ctx.manager.memoryCreateFact(botId, {
            body: body.body,
            categoryId: body.categoryId,
            volatility: body.volatility,
          }),
        );
        return true;
      }
      if (segments[5] && segments.length === 6) {
        const factId = decodeURIComponent(segments[5]);
        if (method === "PATCH") {
          const body = await readJson(req);
          sendJson(
            res,
            200,
            await ctx.manager.updateFactFields(botId, factId, {
              body: body.body,
              categoryId: body.categoryId,
              locked: body.locked,
              volatility: body.volatility,
            }),
          );
          return true;
        }
        if (method === "DELETE") {
          sendJson(res, 200, await ctx.manager.forgetFact(botId, factId));
          return true;
        }
        throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
      }
      if (segments[5] && segments[6] === "restore" && segments.length === 7 && method === "POST") {
        sendJson(
          res,
          200,
          await ctx.manager.restoreFact(botId, decodeURIComponent(segments[5]!)),
        );
        return true;
      }
      throw new HttpError(404, "NOT_FOUND", "not found");
    }
    if (segments[4] === "episodes") {
      if (segments.length === 5 && method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? "50");
        sendJson(
          res,
          200,
          await ctx.manager.memoryEpisodes(
            botId,
            Number.isFinite(limit) ? limit : 50,
            url.searchParams.get("includeArchived") === "1",
          ),
        );
        return true;
      }
      if (segments[5] && segments.length === 6) {
        const episodeId = decodeURIComponent(segments[5]);
        if (method === "PATCH") {
          const body = await readJson(req);
          sendJson(res, 200, await ctx.manager.memoryUpdateEpisode(botId, episodeId, body));
          return true;
        }
        if (method === "DELETE") {
          sendJson(res, 200, await ctx.manager.memoryArchiveEpisode(botId, episodeId));
          return true;
        }
        throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
      }
      if (segments[5] && segments[6] === "restore" && segments.length === 7 && method === "POST") {
        sendJson(
          res,
          200,
          await ctx.manager.memoryRestoreEpisode(botId, decodeURIComponent(segments[5]!)),
        );
        return true;
      }
      throw new HttpError(404, "NOT_FOUND", "not found");
    }
    if (method === "GET" && segments[4] === "commits" && segments[5] && segments.length === 6) {
      sendJson(res, 200, {
        hash: segments[5],
        diff: await ctx.manager.memoryShow(botId, decodeURIComponent(segments[5])),
      });
      return true;
    }
    if (method === "GET" && segments.length === 4) {
      sendJson(res, 200, { commits: await ctx.manager.memoryLog(botId) });
      return true;
    }
    throw new HttpError(404, "NOT_FOUND", "not found");
  }

  if (segments[3] === "history" && method === "GET" && segments.length === 4) {
    // /api/bots/:id/history → 会话记录（log.jsonl，压缩前的内容也在）
    const limitRaw = Number(url.searchParams.get("limit") ?? "50");
    const beforeRaw = Number(url.searchParams.get("before"));
    const before = Number.isFinite(beforeRaw) && url.searchParams.has("before") ? beforeRaw : undefined;
    sendJson(
      res,
      200,
      await ctx.manager.conversationHistory(
        botId,
        Number.isFinite(limitRaw) ? limitRaw : 50,
        before,
      ),
    );
    return true;
  }

  if (segments[3] === "conversation" && segments[4] === "reset" && method === "POST") {
    const body = await readJson(req);
    sendJson(res, 200, await ctx.manager.resetConversation(botId, body.archive !== false));
    return true;
  }

  if (segments[3] === "conversation" && segments[4] === "compact" && method === "POST") {
    // 输入框 /compact：手动把早期上下文压成摘要
    sendJson(res, 200, await ctx.manager.compactConversation(botId));
    return true;
  }

  if (segments[3] === "conversation" && method === "GET") {
    const limit = Number(url.searchParams.get("limit") ?? "50");
    const before = url.searchParams.get("before") ?? undefined;
    sendJson(
      res,
      200,
      await ctx.manager.snapshot(botId, Number.isFinite(limit) ? limit : 50, before),
    );
    return true;
  }

  // 快照不携带 thinking；执行详情打开时才按需读取，避免每轮拉几百 KB 思考过程
  if (
    segments[3] === "turns" &&
    segments[4] &&
    segments[5] === "thinking" &&
    segments.length === 6 &&
    method === "GET"
  ) {
    const thinking = await ctx.manager.turnThinking(botId, decodeURIComponent(segments[4]));
    if (thinking === null) throw new HttpError(404, "TURN_NOT_FOUND", "turn not found");
    sendJson(res, 200, { thinking });
    return true;
  }

  if (
    segments[3] === "turns" &&
    segments[4] &&
    segments[5] === "replay" &&
    segments.length === 6 &&
    method === "POST"
  ) {
    const body = await readJson(req);
    const input = typeof body.input === "string" ? body.input : "";
    const clientTurnId = typeof body.clientTurnId === "string" ? body.clientTurnId : "";
    const attachments = body.attachments;
    if (attachments !== undefined && !Array.isArray(attachments)) {
      throw new HttpError(422, "INVALID_INPUT", "attachments must be an array");
    }
    const result = await ctx.manager.replayTurn(
      botId,
      decodeURIComponent(segments[4]),
      input,
      clientTurnId,
      { attachments },
    );
    sendJson(res, 202, result);
    return true;
  }

  if (segments[3] === "turns" && method === "POST") {
    const body = await readJson(req);
    const ownerNodeId = await ctx.manager.getBotDeployment(botId);
    // 远端部署的 bot 由节点执行；节点离线时不静默排队，落盘为失败 turn 在对话里显示
    if (ownerNodeId && !await probeNodeOnline(ctx, ownerNodeId)) {
      const taskId = "turn-" + botId + "-" + randomUUID();
      const clientTurnId = typeof body.clientTurnId === "string" ? body.clientTurnId : "";
      const input = typeof body.input === "string" ? body.input : "";
      await ctx.manager.recordRemoteTurn({
        botId, turnId: taskId, clientTurnId, nodeId: ownerNodeId,
        userInput: input, output: "远端节点离线，消息未送达，请稍后重试。", ok: false,
        errorCode: "NODE_OFFLINE",
      });
      sendJson(res, 202, { turnId: taskId, remote: true, nodeId: ownerNodeId, failed: true });
      return true;
    }
    // 阶段 2b：远端部署的 Bot 也在控制面运行 AgentRuntime；工具/FS 经节点执行器路由。
    // 节点在线时走本地 startTurn（runtime 已注入节点执行器）；离线时上方已落盘失败 turn。
    const input = typeof body.input === "string" ? body.input : "";
    const clientTurnId = typeof body.clientTurnId === "string" ? body.clientTurnId : "";
    const attachments = body.attachments;
    const steerTurnId = typeof body.steerTurnId === "string" ? body.steerTurnId : undefined;
    const forceNew = body.forceNew === true;
    if (attachments !== undefined && !Array.isArray(attachments)) {
      throw new HttpError(422, "INVALID_INPUT", "attachments must be an array");
    }
    // @提及其他 Bot：发起方对话留影子 Turn，目标 Bot 执行后回复回填
    // 带附件时不转发：附件路径只对当前 Bot 的 workspace 有效
    const mentioned =
      attachments && attachments.length > 0
        ? null
        : steerTurnId || forceNew || ctx.manager.hasSteerableTurn(botId)
          ? null
          : await ctx.manager.resolveMention(botId, input);
    const result = mentioned
      ? await ctx.manager.forwardTurn(botId, mentioned.id, input, clientTurnId)
      : await ctx.manager.startTurn(botId, input, clientTurnId, {
          attachments,
          steerTurnId,
          forceNew,
        });
    sendJson(res, 202, result);
    return true;
  }

  if (segments[3] === "cancel" && method === "POST") {
    const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
    const targetTurnId = typeof body.turnId === "string" ? body.turnId : undefined;
    const turnId = await ctx.manager.cancel(botId, targetTurnId);
    sendJson(res, 200, { turnId });
    return true;
  }

  if (segments[3] === "tools" && segments[4] && method === "GET") {
    const content = await ctx.manager.toolOutput(botId, decodeURIComponent(segments[4]));
    if (content === null) throw new HttpError(404, "NOT_FOUND", "tool output not found");
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(content);
    return true;
  }

  if (segments[3] === "workspace" && segments[4] === "file" && method === "GET") {
    const file = await ctx.manager.workspaceDownload(botId, url.searchParams.get("path") ?? "");
    await sendWorkspaceDownload(res, file);
    return true;
  }

  if (segments[3] === "workspace" && segments[4] === "content" && method === "GET") {
    const file = await ctx.manager.workspaceDownload(botId, url.searchParams.get("path") ?? "");
    await sendWorkspaceContent(req, res, file);
    return true;
  }

  if (segments[3] === "workspace" && segments[4] === "import" && method === "POST") {
    const body = await readJson(req, 36 * 1024 * 1024);
    const name = body.name;
    const content = body.content;
    if (typeof name !== "string" || typeof content !== "string") {
      throw new HttpError(422, "INVALID_INPUT", "name and content are required");
    }
    sendJson(res, 200, await ctx.manager.workspaceImport(botId, name, content));
    return true;
  }

  if (segments[3] === "workspace" && segments[4] === "content" && method === "PUT") {
    const body = await readJson(req);
    const content = (body as { content?: unknown }).content;
    if (typeof content !== "string") throw new HttpError(422, "INVALID_INPUT", "content must be a string");
    const saved = await ctx.manager.workspaceSave(botId, url.searchParams.get("path") ?? "", content);
    sendJson(res, 200, saved);
    return true;
  }

  if (segments[3] === "workspace" && segments[4] === "extract" && method === "GET") {
    const file = await ctx.manager.workspaceDownload(botId, url.searchParams.get("path") ?? "");
    await sendWorkspaceExtractedText(res, file);
    return true;
  }

  // 只移除会话里的产物引用，磁盘文件保留
  if (segments[3] === "workspace" && segments[4] === "artifact" && method === "DELETE") {
    const owner = url.searchParams.get("owner") ?? botId;
    sendJson(res, 200, await ctx.manager.removeArtifact(botId, owner, url.searchParams.get("path") ?? ""));
    return true;
  }

  // 工作面板：真实文件树、Git 状态与单文件 diff（审阅用）
  if (segments[3] === "workspace" && segments[4] === "info" && method === "GET") {
    sendJson(res, 200, await ctx.manager.workspaceInfo(botId));
    return true;
  }
  if (segments[3] === "workspace" && segments[4] === "tree" && method === "GET") {
    sendJson(res, 200, await ctx.manager.workspaceTree(botId, url.searchParams.get("path") ?? ""));
    return true;
  }
  if (segments[3] === "workspace" && segments[4] === "search" && method === "GET") {
    sendJson(res, 200, await ctx.manager.workspaceSearch(botId, url.searchParams.get("q") ?? ""));
    return true;
  }
  if (segments[3] === "workspace" && segments[4] === "git-status" && method === "GET") {
    sendJson(res, 200, await ctx.manager.workspaceGitStatus(botId));
    return true;
  }
  if (segments[3] === "workspace" && segments[4] === "git-diff" && method === "GET") {
    sendJson(res, 200, await ctx.manager.workspaceGitDiff(botId, url.searchParams.get("path") ?? ""));
    return true;
  }

  if (segments[3] === "events" && method === "GET") {
    await subscribeSse(req, res, botId, url, ctx.manager, ctx.auth, ctx.rooms);
    return true;
  }
}
  return false;
}

async function routeHandler_settings_51(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/settings/models/test") {
  if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  const body = await readJson(req);
  sendJson(res, 200, await ctx.manager.testModel(body));
  return true;
}
if (url.pathname === "/api/settings/models/test-video") {
  if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  const body = await readJson(req);
  sendJson(res, 200, await ctx.manager.testModelVideo(body));
  return true;
}
if (url.pathname === "/api/voice/test/tts") {
  if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  requireRole(ctx, req, "node:manage");
  const body = (await readJson(req)) as { text?: unknown };
  const settings = ctx.manager.voiceConfig();
  const tts = settings.tts;
  if (!tts.baseUrl || !tts.model || !tts.voice) {
    throw new HttpError(422, "VOICE_NOT_CONFIGURED", "TTS 尚未配置完整（Base URL / 模型 / 音色）");
  }
  const input =
    typeof body.text === "string" && body.text.trim()
      ? body.text.trim().slice(0, 500)
      : "你好，这是一段语音合成测试。";
  const chunks: Uint8Array[] = [];
  let mime = "audio/pcm";
  let mode: string | undefined;
  let sampleRate = tts.sampleRate;
  try {
    for await (const chunk of synthesizeStream(
      {
        baseUrl: tts.baseUrl,
        apiKey: tts.apiKey,
        model: tts.model,
        input,
        voice: tts.voice,
        format: tts.format,
        speed: tts.speed,
        sampleRate: tts.sampleRate,
        path: tts.path,
        stream: tts.stream,
      },
      AbortSignal.timeout(30_000),
    )) {
      mime = chunk.mime || mime;
      if (chunk.mode) mode = chunk.mode;
      if (chunk.sampleRate) sampleRate = chunk.sampleRate;
      if (chunk.data.length > 0) chunks.push(chunk.data);
    }
  } catch (error) {
    throw new HttpError(502, "VOICE_TTS_ERROR", error instanceof Error ? error.message : String(error));
  }
  const audio = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  sendJson(res, 200, {
    audioBase64: audio.toString("base64"),
    mime,
    format: tts.format,
    ...(sampleRate ? { sampleRate } : {}),
    ...(mode ? { mode } : {}),
  });
  return true;
}
if (url.pathname === "/api/voice/test/stt") {
  if (method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
  requireRole(ctx, req, "node:manage");
  const body = (await readJson(req)) as {
    audioBase64?: unknown;
    mime?: unknown;
    filename?: unknown;
  };
  const settings = ctx.manager.voiceConfig();
  const stt = settings.stt;
  if (!stt.baseUrl || !stt.model) {
    throw new HttpError(422, "VOICE_NOT_CONFIGURED", "STT 尚未配置完整（Base URL / 模型）");
  }
  if (
    typeof body.audioBase64 !== "string" ||
    body.audioBase64.length === 0 ||
    body.audioBase64.length > 16 * 1024 * 1024
  ) {
    throw new HttpError(422, "INVALID_INPUT", "audioBase64 缺失或过大");
  }
  const mime = typeof body.mime === "string" && body.mime.trim() ? body.mime.trim() : "audio/webm";
  const filename =
    typeof body.filename === "string" && body.filename.trim()
      ? body.filename.trim()
      : mime.includes("wav")
        ? "test.wav"
        : "test.webm";
  const language = stt.language?.trim() || settings.language?.trim() || undefined;
  try {
    const text = await transcribeAudio({
      baseUrl: stt.baseUrl,
      apiKey: stt.apiKey,
      model: stt.model,
      audio: new Uint8Array(Buffer.from(body.audioBase64, "base64")),
      filename,
      mime,
      ...(language ? { language } : {}),
      ...(stt.path ? { path: stt.path } : {}),
    });
    sendJson(res, 200, { text });
  } catch (error) {
    throw new HttpError(502, "VOICE_STT_ERROR", error instanceof Error ? error.message : String(error));
  }
  return true;
}
  return false;
}

async function routeHandler_settings_52(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/remote-connections") {
  requireRole(ctx, req, "node:manage");
  const registry = ctx.manager.remoteRegistry();
  if (method === "GET") {
    sendJson(res, 200, { connections: registry.views() });
    return true;
  }
  if (method === "PUT") {
    const body = await readJson(req);
    const saved = await registry.upsert(remoteConnectionFromBody(body));
    // 只重扫被改动的连接，避免多连接时把技能缓存刷成第一个连接
    void ctx.manager.refreshRemoteSkills(saved.id).catch(() => undefined);
    sendJson(res, 200, saved);
    return true;
  }
  throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
}
  return false;
}

async function routeHandler_settings_53(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname.startsWith("/api/remote-connections/")) {
  requireRole(ctx, req, "node:manage");
  const id = decodeURIComponent(url.pathname.slice("/api/remote-connections/".length));
  const registry = ctx.manager.remoteRegistry();
  if (method === "DELETE") {
    const removed = await registry.remove(id);
    if (removed) void ctx.manager.onRemoteConnectionRemoved(id).catch(() => undefined);
    sendJson(res, 200, { ok: removed });
    return true;
  }
  if (method === "POST" && url.searchParams.get("action") === "test") {
    const body = await readJson(req);
    sendJson(res, 200, await registry.test({ ...remoteConnectionFromBody(body), id }));
    return true;
  }
  throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
}
  return false;
}

async function routeHandler_settings_54(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (url.pathname === "/api/settings") {
  if (method === "GET") {
    requirePrincipal(ctx, req);
    sendJson(res, 200, ctx.manager.settingsView());
    return true;
  }
  if (method === "PATCH") {
    requireRole(ctx, req, "node:manage");
    const body = await readJson(req);
    sendJson(
      res,
      200,
      await ctx.manager.updateSettings({
          models: body.models,
          model: body.model,
          fallbackModel: body.fallbackModel,
          fastModel: body.fastModel,
          defaultMaxSteps: body.defaultMaxSteps,
          defaultMaxToolCalls: body.defaultMaxToolCalls,
          defaultWorkspace: body.defaultWorkspace,
          defaultWorkspaceEnv: body.defaultWorkspaceEnv,
          hostName: body.hostName,
          uiFontSize: body.uiFontSize,
          uiTheme: body.uiTheme,
          computer: body.computer,
          voice: body.voice,
          runtime: body.runtime,
        }),
    );
    return true;
  }
  throw new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed");
}
  return false;
}

async function routeHandler_codeagent_55(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
if (segments[1] === "code-agents") {
  if (method === "GET" && segments.length === 2) {
    const cached = ctx.manager.codeAgentProviderViews();
    sendJson(
      res,
      200,
      cached.length > 0 ? ctx.manager.codeAgentProvidersView() : await ctx.manager.refreshCodeAgentViews(),
    );
    return true;
  }
  const envParam = url.searchParams.get("env");
  const agentEnv = envParam === "wsl" || envParam === "remote" ? envParam : "windows";
  const agentConnectionId = url.searchParams.get("connectionId") ?? undefined;
  if (method === "POST" && segments[2] && segments[3] === "refresh" && segments.length === 4) {
    const provider = decodeURIComponent(segments[2]);
    sendJson(res, 200, await ctx.manager.refreshCodeAgentProvider(provider, agentEnv, agentConnectionId));
    return true;
  }
  if (method === "POST" && segments[2] && segments[3] === "install" && segments.length === 4) {
    const provider = decodeURIComponent(segments[2]);
    const result = await ctx.manager.installCodeAgent(provider, agentEnv, agentConnectionId);
    sendJson(res, result.ok ? 200 : 500, result);
    return true;
  }
  if (method === "POST" && segments[2] && segments[3] === "update" && segments.length === 4) {
    const provider = decodeURIComponent(segments[2]);
    sendJson(res, 200, await ctx.manager.updateCodeAgent(provider, agentEnv, agentConnectionId));
    return true;
  }
  if (
    segments[1] === "code-agents" &&
    segments[2] === "runs" &&
    segments[3] &&
    segments.length === 4
  ) {
    const botId = resolveBotId(decodeURIComponent(segments[3]));
    await assertBotVisible(ctx, req, botId);
    const provider = url.searchParams.get("provider") ?? undefined;
    sendJson(res, 200, await ctx.manager.codeAgentRuns(botId, provider));
    return true;
  }
  if (
    segments[1] === "code-agents" &&
    segments[2] === "runs" &&
    segments[3] &&
    segments[4] &&
    segments.length === 5
  ) {
    const botId = resolveBotId(decodeURIComponent(segments[3]));
    await assertBotVisible(ctx, req, botId);
    const log = await ctx.manager.codeAgentRunLog(botId, decodeURIComponent(segments[4]));
    if (log === null) throw new HttpError(404, "RUN_NOT_FOUND", "run log not found");
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(log);
    return true;
  }
  if (segments[2] === "attach" && segments[3] && segments.length === 4) {
    const botId = resolveBotId(decodeURIComponent(segments[3]));
    await assertBotVisible(ctx, req, botId);
    if (method === "POST") {
      sendJson(res, 200, await ctx.manager.attachCodeAgent(botId));
      return true;
    }
    if (method === "DELETE") {
      sendJson(res, 200, await ctx.manager.detachCodeAgent(botId));
      return true;
    }
  }
  if (segments[2] === "attach" && segments[4] === "send" && method === "POST" && segments.length === 5) {
    const botId = resolveBotId(decodeURIComponent(segments[3] ?? ""));
    await assertBotVisible(ctx, req, botId);
    const body = await readJson(req);
    sendJson(res, 200, await ctx.manager.sendToCodeAgent(botId, String(body.text ?? "")));
    return true;
  }
  if (segments[2] === "attach" && segments[4] === "cancel" && method === "POST" && segments.length === 5) {
    const botId = resolveBotId(decodeURIComponent(segments[3] ?? ""));
    await assertBotVisible(ctx, req, botId);
    await ctx.manager.cancelCodeAgent(botId);
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (segments[2] && segments[3] === "config" && segments.length === 4) {
    const provider = decodeURIComponent(segments[2]);
    if (method === "GET") {
      sendJson(res, 200, await ctx.manager.codeAgentConfigView(provider));
      return true;
    }
    if (method === "PATCH") {
      const body = await readJson(req);
      sendJson(
        res,
        200,
        await ctx.manager.updateCodeAgentConfig(provider, {
          ...body,
          provider: provider as CodeAgentProvider,
        }),
      );
      return true;
    }
    if (method === "DELETE") {
      sendJson(res, 200, await ctx.manager.resetCodeAgentConfig(provider));
      return true;
    }
  }
  throw new HttpError(404, "NOT_FOUND", "code agents route not found");
}
  return false;
}

/** 检查点路由：GET/POST /api/bots/:id/checkpoints、POST /api/bots/:id/checkpoints/:cpId/restore */
async function routeHandler_checkpoint_56(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
  if (segments[1] === "bots" && segments[2] && segments[3] === "checkpoints") {
    const botId = resolveBotId(decodeURIComponent(segments[2]));
    await assertBotVisible(ctx, req, botId);
    if (segments.length === 4) {
      if (method === "GET") {
        sendJson(res, 200, { botId, checkpoints: await ctx.manager.listCheckpoints(botId) });
        return true;
      }
      if (method === "POST") {
        const body = await readJson(req);
        const turnIndex = typeof body.turnIndex === "number" ? body.turnIndex : 0;
        const source = body.source === "manual" ? "manual" : "turn";
        sendJson(res, 200, await ctx.manager.createCheckpoint(botId, turnIndex, source));
        return true;
      }
    }
    if (segments.length === 6 && segments[5] === "restore" && method === "POST") {
      const cpId = decodeURIComponent(segments[4]);
      sendJson(res, 200, await ctx.manager.restoreCheckpoint(botId, cpId));
      return true;
    }
  }
  return false;
}

/** 统一任务中心（阶段 4）：GET /api/tasks/active、GET /api/tasks/:id、POST cancel/retry。 */
async function routeHandler_tasks_57(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
  if (segments[1] !== "tasks") return false;
  const principal = requirePrincipal(ctx, req);
  const botIds = await scopedBotIds(ctx, principal);

  if (segments.length === 3 && segments[2] === "active" && method === "GET") {
    sendJson(res, 200, ctx.manager.tasksActive(botIds));
    return true;
  }
  if (segments.length === 3 && method === "GET") {
    const task = ctx.manager.tasksGet(decodeURIComponent(segments[2]), botIds);
    if (!task) throw new HttpError(404, "TASK_NOT_FOUND", "task not found");
    sendJson(res, 200, task);
    return true;
  }
  if (segments.length === 4 && segments[3] === "cancel" && method === "POST") {
    sendJson(res, 200, await ctx.manager.tasksCancel(decodeURIComponent(segments[2]), botIds));
    return true;
  }
  if (segments.length === 4 && segments[3] === "retry" && method === "POST") {
    const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
    const input = typeof body.input === "string" ? body.input : "";
    const clientTurnId = typeof body.clientTurnId === "string" ? body.clientTurnId : "retry-" + Date.now();
    sendJson(res, 202, await ctx.manager.tasksRetry(decodeURIComponent(segments[2]), input, clientTurnId, botIds));
    return true;
  }
  return false;
}


/** 事项与“今天”聚合：/api/today、/api/matters/*（按当前主体可见 Bot 过滤）。 */
async function routeHandler_assistant_62(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  ctx: HandlerContext,
  segments: string[],
  method: string,
): Promise<boolean> {
  const pathname = url.pathname;
  if (
    !pathname.startsWith("/api/today") &&
    !pathname.startsWith("/api/matters") &&
    !pathname.startsWith("/api/action-requests") &&
    !pathname.startsWith("/api/action-gate") &&
    !pathname.startsWith("/api/digest-settings") &&
    !pathname.startsWith("/api/profile") &&
    !pathname.startsWith("/api/bot-proposals")
  ) {
    return false;
  }
  const principal = requirePrincipal(ctx, req);
  const digestOwnerKey = principal.kind === "user" && principal.userId ? principal.userId : "owner";
  const parseTime = (value: unknown): number | null | undefined => {
    if (value === null || value === "") return null;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const numeric = Number(value);
      if (Number.isFinite(numeric) && numeric > 0) return numeric;
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    return undefined;
  };
  const parseAssignee = (value: unknown): { kind: "owner" } | { kind: "bot"; botId: string } | undefined => {
    if (value === "owner") return { kind: "owner" };
    if (typeof value === "string" && value.trim()) return { kind: "bot", botId: value.trim() };
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const raw = value as { kind?: unknown; botId?: unknown };
      if (raw.kind === "owner") return { kind: "owner" };
      if (raw.kind === "bot" && typeof raw.botId === "string" && raw.botId.trim()) {
        return { kind: "bot", botId: raw.botId.trim() };
      }
    }
    return undefined;
  };

  if (pathname === "/api/today" && method === "GET") {
    const allowed = await scopedBotIds(ctx, principal);
    sendJson(res, 200, await ctx.manager.todayView(allowed, digestOwnerKey));
    return true;
  }

  const profileOwner = principal.kind === "user" ? principal.userId : undefined;
  if (pathname === "/api/profile" && method === "GET") {
    sendJson(res, 200, await ctx.manager.profileView(profileOwner));
    return true;
  }
  if (pathname === "/api/profile/sections" && method === "POST") {
    const body = await readJson(req);
    const section = await ctx.manager.profileSectionUpsert(
      profileOwner,
      {
        ...(typeof body.id === "string" && body.id ? { id: body.id } : {}),
        title: String(body.title ?? ""),
        ...(typeof body.category === "string" ? { category: body.category } : {}),
        ...(body.sensitivity !== undefined ? { sensitivity: body.sensitivity } : {}),
        content: String(body.content ?? ""),
      },
      "user",
    );
    sendJson(res, 200, { section });
    return true;
  }
  const profileSectionMatch = /^\/api\/profile\/sections\/([^/]+)$/.exec(pathname);
  if (profileSectionMatch && method === "DELETE") {
    const removed = await ctx.manager.profileSectionDelete(profileOwner, decodeURIComponent(profileSectionMatch[1]!));
    sendJson(res, 200, { removed });
    return true;
  }
  const profileProposalMatch = /^\/api\/profile\/proposals\/([^/]+)\/decide$/.exec(pathname);
  if (profileProposalMatch && method === "POST") {
    const body = await readJson(req);
    const proposal = await ctx.manager.profileDecision(profileOwner, decodeURIComponent(profileProposalMatch[1]!), body.accept === true);
    sendJson(res, 200, { proposal });
    return true;
  }
  if (pathname === "/api/digest-settings" && method === "GET") {
    sendJson(res, 200, ctx.manager.digestSettingsView(digestOwnerKey));
    return true;
  }
  if (pathname === "/api/digest-settings" && method === "PATCH") {
    const body = await readJson(req);
    const patch: import("@hl/contracts").DigestSettingsView = {
      digestTime: typeof body.digestTime === "string" ? body.digestTime : "",
      quietStart: typeof body.quietStart === "string" ? body.quietStart : "",
      quietEnd: typeof body.quietEnd === "string" ? body.quietEnd : "",
      narrative: body.narrative === true,
    };
    const current = ctx.manager.digestSettingsView(digestOwnerKey);
    sendJson(res, 200, await ctx.manager.updateDigestSettings({
      digestTime: patch.digestTime || current.digestTime,
      quietStart: patch.quietStart || current.quietStart,
      quietEnd: patch.quietEnd || current.quietEnd,
      narrative: body.narrative !== undefined ? body.narrative === true : current.narrative,
    }, digestOwnerKey));
    return true;
  }
  if (pathname === "/api/bot-proposals" && method === "GET") {
    const allowed = await scopedBotIds(ctx, principal);
    sendJson(res, 200, {
      proposals: await ctx.manager.botProposalViews({
        ...(allowed ? { allowedBotIds: allowed } : {}),
      }),
    });
    return true;
  }
  const proposalDecide = /^\/api\/bot-proposals\/([^/]+)\/(accept|decline)$/.exec(pathname);
  if (proposalDecide && method === "POST") {
    const allowed = await scopedBotIds(ctx, principal);
    const options = allowed ? { allowedBotIds: allowed } : {};
    const id = decodeURIComponent(proposalDecide[1]!);
    if (proposalDecide[2] === "accept") {
      sendJson(res, 200, await ctx.manager.acceptBotProposal(id, options));
    } else {
      sendJson(res, 200, { proposal: await ctx.manager.declineBotProposal(id, options) });
    }
    return true;
  }
  if (pathname === "/api/action-gate" && method === "GET") {
    sendJson(res, 200, ctx.manager.actionGateStatus());
    return true;
  }
  if (pathname === "/api/action-gate" && method === "PATCH") {
    const body = await readJson(req);
    const mode = body.mode === "standard" ? "standard" : "open";
    sendJson(res, 200, await ctx.manager.setActionGateMode(mode));
    return true;
  }
  if (pathname === "/api/action-requests" && method === "GET") {
    const allowed = await scopedBotIds(ctx, principal);
    sendJson(res, 200, { requests: ctx.manager.actionRequestViews(allowed) });
    return true;
  }
  const actionDecide = /^\/api\/action-requests\/([^/]+)\/decide$/.exec(pathname);
  if (actionDecide && method === "POST") {
    const body = await readJson(req);
    const allowed = await scopedBotIds(ctx, principal);
    const request = await ctx.manager.decideActionRequest(decodeURIComponent(actionDecide[1]!), body.approved === true, allowed ? { allowedBotIds: allowed } : {});
    sendJson(res, 200, { request });
    return true;
  }

  if (pathname === "/api/matters" && method === "GET") {
    const botId = url.searchParams.get("botId") || undefined;
    const allowed = await scopedBotIds(ctx, principal, botId);
    const statusRaw = url.searchParams.get("status");
    const statuses = statusRaw
      ? statusRaw.split(",").map((s) => s.trim()).filter((s): s is import("@hl/contracts").MatterStatus => (MATTER_STATUSES as readonly string[]).includes(s))
      : undefined;
    const limitRaw = Number(url.searchParams.get("limit") ?? 100);
    sendJson(
      res,
      200,
      await ctx.manager.matterList({
        ...(allowed ? { allowedBotIds: allowed } : {}),
        ...(statuses && statuses.length > 0 ? { statuses } : {}),
        includeClosed: url.searchParams.get("includeClosed") === "1",
        includeBackground: url.searchParams.get("includeBackground") === "1",
        ...(url.searchParams.get("cursor") ? { cursor: url.searchParams.get("cursor")! } : {}),
        limit: Number.isFinite(limitRaw) ? limitRaw : 100,
      }),
    );
    return true;
  }

  if (pathname === "/api/matters" && method === "POST") {
    const body = await readJson(req);
    const allowed = await scopedBotIds(ctx, principal);
    const ownerBotId =
      (typeof body.ownerBotId === "string" && body.ownerBotId.trim()) ||
      (typeof body.botId === "string" && body.botId.trim()) ||
      "main";
    const assignee = parseAssignee(body.assignee);
    const followUpAt = parseTime(body.followUpAt);
    const matter = await ctx.manager.matterCreate(
      { kind: "owner" },
      {
        title: String(body.title ?? ""),
        ownerBotId,
        origin: "user",
        visibility: body.visible === false || body.visibility === "background" ? "background" : "listed",
        ...(typeof body.description === "string" ? { description: body.description } : {}),
        ...(typeof body.doneMeans === "string" ? { doneMeans: body.doneMeans } : {}),
        ...(assignee ? { assignee } : {}),
        ...(typeof followUpAt === "number" ? { followUpAt } : {}),
      },
      { ...(allowed ? { allowedBotIds: allowed } : {}), fallbackBotId: ownerBotId },
    );
    sendJson(res, 201, { matter });
    return true;
  }

  const match = /^\/api\/matters\/([^/]+)(?:\/(answer|comment|wake|ask))?$/.exec(pathname);
  if (!match) return false;
  const id = decodeURIComponent(match[1]!);
  const action = match[2];
  const allowed = await scopedBotIds(ctx, principal);

  if (!action && method === "GET") {
    sendJson(res, 200, await ctx.manager.matterDetail(id, allowed));
    return true;
  }
  if (!action && method === "PATCH") {
    const body = await readJson(req);
    const patch: import("@hl/contracts").MatterPatchInput = {};
    if (typeof body.title === "string") patch.title = body.title;
    if (typeof body.description === "string") patch.description = body.description;
    if (typeof body.doneMeans === "string") patch.doneMeans = body.doneMeans;
    if (typeof body.status === "string" && (MATTER_STATUSES as readonly string[]).includes(body.status)) {
      patch.status = body.status as import("@hl/contracts").MatterStatus;
    }
    if (typeof body.waitReason === "string") patch.waitReason = body.waitReason;
    if (typeof body.reason === "string") patch.reason = body.reason;
    if (body.force === true) patch.force = true;
    if (typeof body.expectedVersion === "number") patch.expectedVersion = body.expectedVersion;
    if (body.followUpAt !== undefined) {
      const ts = parseTime(body.followUpAt);
      if (ts === undefined) throw new HttpError(422, "INVALID_INPUT", "followUpAt 无法解析");
      patch.followUpAt = ts;
    }
    if (body.snoozedUntil !== undefined || body.snoozeUntil !== undefined) {
      const raw = body.snoozedUntil !== undefined ? body.snoozedUntil : body.snoozeUntil;
      const ts = parseTime(raw);
      if (ts === undefined) throw new HttpError(422, "INVALID_INPUT", "snoozeUntil 无法解析");
      patch.snoozedUntil = ts;
    }
    if (body.assignee !== undefined) {
      const assignee = parseAssignee(body.assignee);
      if (!assignee) throw new HttpError(422, "INVALID_INPUT", "assignee 无效");
      patch.assignee = assignee;
    }
    if (body.visibility === "listed" || body.visibility === "background") patch.visibility = body.visibility;
    const matter = await ctx.manager.matterUpdate({ kind: "owner" }, id, patch, allowed ? { allowedBotIds: allowed } : {});
    sendJson(res, 200, { matter });
    return true;
  }
  if (action === "answer" && method === "POST") {
    const body = await readJson(req);
    const answers: Record<string, { picks?: number[]; text?: string }> = {};
    if (body.answers && typeof body.answers === "object" && !Array.isArray(body.answers)) {
      for (const [key, value] of Object.entries(body.answers as Record<string, unknown>)) {
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        const raw = value as Record<string, unknown>;
        answers[key] = {
          ...(Array.isArray(raw.picks) ? { picks: raw.picks.filter((pick): pick is number => Number.isInteger(pick)) } : {}),
          ...(typeof raw.text === "string" ? { text: raw.text } : {}),
        };
      }
    }
    const result = await ctx.manager.matterAnswer(
      id,
      {
        answers,
        ...(typeof body.answerId === "string" && body.answerId.trim() ? { answerId: body.answerId.trim() } : {}),
      },
      { kind: "owner" },
      allowed ? { allowedBotIds: allowed } : {},
    );
    sendJson(res, 200, result);
    return true;
  }
  if (action === "comment" && method === "POST") {
    const body = await readJson(req);
    const matter = await ctx.manager.matterComment(
      { kind: "owner" },
      id,
      String(body.text ?? ""),
      allowed ? { allowedBotIds: allowed } : {},
    );
    sendJson(res, 200, { matter });
    return true;
  }
  if (action === "wake" && method === "POST") {
    const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
    const result = await ctx.manager.matterWake(id, {
      ...(allowed ? { allowedBotIds: allowed } : {}),
      ...(typeof body.note === "string" ? { note: body.note } : {}),
    });
    sendJson(res, 200, result);
    return true;
  }
  if (action === "ask" && method === "POST") {
    const body = await readJson(req);
    const matter = await ctx.manager.matterAsk({ kind: "owner" }, id, body as never, allowed ? { allowedBotIds: allowed } : {});
    sendJson(res, 200, { matter });
    return true;
  }
  return false;
}

/** Web Push 订阅：状态、订阅、退订、测试通知；仅当前登录账号可见。 */
async function pushApiUser(ctx: HandlerContext, req: http.IncomingMessage): Promise<string> {
  const principal = requirePrincipal(ctx, req);
  return principal.userId || "owner";
}

async function routeHandler_push_58(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
  if (method !== "GET" || url.pathname !== "/api/push/status") return false;
  const userId = await pushApiUser(ctx, req);
  sendJson(res, 200, { ok: true, ...ctx.push.status(userId) });
  return true;
}

async function routeHandler_push_59(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
  if (method !== "POST" || url.pathname !== "/api/push/subscribe") return false;
  const userId = await pushApiUser(ctx, req);
  const body = await readJson(req);
  if (!body.subscription || typeof body.subscription !== "object") {
    throw new HttpError(422, "INVALID_PUSH_SUBSCRIPTION", "subscription object is required");
  }
  try {
    const status = await ctx.push.subscribe(
      userId,
      body.subscription as RawPushSubscription,
      typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined,
    );
    sendJson(res, 200, { ok: true, ...status });
  } catch (error) {
    if (error instanceof Error && error.message === "INVALID_PUSH_SUBSCRIPTION") {
      throw new HttpError(422, "INVALID_PUSH_SUBSCRIPTION", "invalid push subscription");
    }
    throw error;
  }
  return true;
}

async function routeHandler_push_60(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
  if (method !== "POST" || url.pathname !== "/api/push/unsubscribe") return false;
  const userId = await pushApiUser(ctx, req);
  const body = await readJson(req);
  const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : "";
  if (!endpoint) throw new HttpError(422, "INVALID_INPUT", "endpoint is required");
  sendJson(res, 200, { ok: true, ...(await ctx.push.unsubscribe(userId, endpoint)) });
  return true;
}

async function routeHandler_push_61(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: HandlerContext, segments: string[], method: string): Promise<boolean> {
  if (method !== "POST" || url.pathname !== "/api/push/test") return false;
  const userId = await pushApiUser(ctx, req);
  const result = await ctx.push.test(userId);
  sendJson(res, 200, { ok: true, ...result });
  return true;
}

/** 全局端点：要求已认证主体；未认证一律 401。 */
function requirePrincipal(ctx: HandlerContext, req: http.IncomingMessage): import("@hl/contracts").Principal {
  const principal = ctx.auth.authenticate(req.headers.cookie);
  if (!principal) throw new HttpError(401, "UNAUTHENTICATED", "authentication required");
  return principal;
}

/** 管理端点：要求 node:manage 权限，失败抛出与旧响应一致的 HttpError。 */
function requireNodeManage(ctx: HandlerContext, req: http.IncomingMessage): import("@hl/contracts").Principal {
  const principal = ctx.auth.authenticate(req.headers.cookie);
  if (!ctx.auth.authorize(principal, "node:manage")) {
    throw new HttpError(principal ? 403 : 401, principal ? "FORBIDDEN" : "UNAUTHENTICATED", "forbidden");
  }
  return principal!;
}

/** 普通登录态端点：与旧 `authenticate + isAuthorized` 判定一致。 */
function requireAuthPrincipal(ctx: HandlerContext, req: http.IncomingMessage): import("@hl/contracts").Principal {
  const principal = ctx.auth.authenticate(req.headers.cookie);
  if (!principal || !ctx.auth.isAuthorized(req.headers.cookie)) {
    throw new HttpError(401, "AUTH_REQUIRED", "authentication required");
  }
  return principal;
}

/** 全局端点：要求角色满足动作要求（owner/admin 管理操作）。 */
function requireRole(ctx: HandlerContext, req: http.IncomingMessage, action: string): import("@hl/contracts").Principal {
  const principal = requirePrincipal(ctx, req);
  if (!ctx.auth.authorize(principal, action)) {
    throw new HttpError(403, "FORBIDDEN", "forbidden");
  }
  return principal;
}

/** 当前主体可见的 Bot id 集合（多租户隔离）。 */
/** 账号模式下当前用户是否已有自己的主 Bot（main-<hash> 或归属自己的 main） */
async function ownedMainBotIdFor(
  principal: import("@hl/contracts").Principal | null,
  bots: Array<{ id: string; alias?: string }>,
  ownerOf: (botId: string) => Promise<string | undefined>,
): Promise<string | undefined> {
  if (principal?.kind !== "user" || !principal.userId) return undefined;
  const expected = "main-" + principal.userId.replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase();
  for (const bot of bots) {
    if (bot.id !== expected && bot.id !== "main" && bot.alias !== "main") continue;
    if ((await ownerOf(bot.id)) === principal.userId) return bot.id;
  }
  return undefined;
}

async function visibleBotIdsForManager(manager: BotManager, principal: import("@hl/contracts").Principal | null): Promise<Set<string>> {
  const bots = manager.botSummaries();
  const ownedMainId = await ownedMainBotIdFor(principal, bots, (id) => manager.getBotOwner(id));
  const ids = new Set<string>();
  for (const bot of bots) {
    const owner = await manager.getBotOwner(bot.id);
    if (!canAccessBot(owner, principal)) continue;
    // 账号模式下已有自己的主 Bot 时，不再把单用户时期不带 owner 的旧 main 当作独立 Bot 列出
    if (ownedMainId && principal?.kind === "user" && bot.id === "main" && (!owner || owner === "__owner__")) continue;
    ids.add(bot.id);
  }
  return ids;
}

/** 清除 Bot 的远端部署归属；停止并移除远端 Bot 子进程，最后一个使用者释放节点凭证。 */
async function releaseBotDeployment(ctx: HandlerContext, botId: string): Promise<void> {
  const nodeId = await ctx.manager.getBotDeployment(botId);
  if (!nodeId) return;
  try {
    const baseUrl = await nodeBaseUrl(ctx, nodeId);
    const deployment = ctx.nodeRegistry.getDeployment(nodeId);
    if (baseUrl) {
      await fetch(baseUrl + "/v1/bots/" + encodeURIComponent(botId) + "/remove", {
        method: "POST",
        headers: { authorization: "Bearer " + (deployment.invokeCredential ?? "") },
        signal: AbortSignal.timeout(15_000),
      }).catch(() => undefined);
    }
  } catch {
    // 节点离线时仍清除控制面部署归属，避免 Bot 卡在不可达节点
  }
  await ctx.nodeRegistry.removeBot(nodeId, botId).catch(() => undefined);
  await ctx.manager.clearBotDeployment(botId);
  await ctx.refreshNodeBots?.();
  for (const bot of ctx.manager.botSummaries()) {
    if (bot.id !== botId && (await ctx.manager.getBotDeployment(bot.id)) === nodeId) return;
  }
  await ctx.nodeRegistry.revokeToken(nodeId).catch(() => false);
}

/** 当前主体可见的 Bot id 集合（多租户隔离）。 */
async function visibleBotIdsFor(ctx: HandlerContext, principal: import("@hl/contracts").Principal | null): Promise<Set<string>> {
  return visibleBotIdsForManager(ctx.manager, principal);
}

/** 非管理员的全局查询必须限定到可见 Bot；管理员/匿名 owner 返回 undefined 不过滤。 */
async function scopedBotIds(ctx: HandlerContext, principal: import("@hl/contracts").Principal, botId?: string): Promise<string[] | undefined> {
  if (principal.kind === "anonymous" || principal.role === "owner" || principal.role === "admin") {
    return botId ? [botId] : undefined;
  }
  const visible = await visibleBotIdsFor(ctx, principal);
  const ids = botId ? (visible.has(botId) ? [botId] : []) : [...visible];
  if (botId && !visible.has(botId)) {
    throw new HttpError(403, "FORBIDDEN", "bot not visible");
  }
  return ids;
}

/** 断言当前 principal 可访问该 bot；不可见直接抛 403/401 */
async function assertBotVisible(ctx: HandlerContext, req: http.IncomingMessage, botId: string): Promise<void> {
  const principal = ctx.auth.authenticate(req.headers.cookie);
  if (!canAccessBot(await ctx.manager.getBotOwner(botId), principal)) {
    throw new HttpError(principal ? 403 : 401, principal ? "FORBIDDEN" : "UNAUTHENTICATED", "bot not visible");
  }
}
/** 过滤当前 principal 可见的 bot（多用户隔离：每个用户只看自己名下的 bot） */
async function visibleBotIds(ctx: HandlerContext, principal: import("@hl/contracts").Principal | null, bots: Array<{ id: string; alias?: string }>): Promise<Set<string>> {
  const ownedMainId = await ownedMainBotIdFor(principal, bots, (id) => ctx.manager.getBotOwner(id));
  const ids = new Set<string>();
  for (const bot of bots) {
    const owner = await ctx.manager.getBotOwner(bot.id);
    if (!canAccessBot(owner, principal)) continue;
    // 账号模式下已有自己的主 Bot 时，不再把单用户时期不带 owner 的旧 main 当作独立 Bot 列出
    if (ownedMainId && principal?.kind === "user" && bot.id === "main" && (!owner || owner === "__owner__")) continue;
    ids.add(bot.id);
  }
  return ids;
}
function resolveBotId(raw: string): string {
  const botId = decodeURIComponent(raw);
  if (!/^[A-Za-z0-9._:-]+$/.test(botId) || botId === "." || botId === "..") {
    throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
  }
  return botId;
}

/**
 * 终端 WebSocket 握手与消息循环。
 * 处理 /api/shell/ws（/api/computer/live/ws 由 handleComputerLiveUpgrade 接管），
 * 其余 upgrade 请求直接关闭。认证与 HTTP 一致：cookie 校验 + origin 校验。
 */
async function handleShellUpgrade(
  req: http.IncomingMessage,
  socket: import("node:stream").Duplex,
  head: Buffer,
  wss: WebSocketServer,
  auth: AuthService,
  manager: BotManager,
): Promise<void> {
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    socket.destroy();
    return;
  }
  if (url.pathname !== "/api/shell/ws") {
    socket.destroy();
    return;
  }
  const reject = (code: number, reason: string): void => {
    socket.write(
      `HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
    socket.destroy();
  };
  if (!auth.isAuthorized(req.headers.cookie)) {
    reject(401, "Unauthorized");
    return;
  }
  if (!auth.originAllowed(req.headers.origin)) {
    reject(403, "Forbidden");
    return;
  }
  let botId: string;
  try {
    botId = resolveBotId(url.searchParams.get("botId") ?? "");
  } catch {
    reject(404, "Not Found");
    return;
  }
  const cols = Math.min(400, Math.max(20, Number(url.searchParams.get("cols")) || 100));
  const rows = Math.min(200, Math.max(5, Number(url.searchParams.get("rows")) || 26));

  wss.handleUpgrade(req, socket, head, (ws) => {
    void runShellSocket(ws, manager, botId, cols, rows);
  });
}

/**
 * 实时桌面 WebSocket 握手：与终端 WS 相同的 cookie + origin 认证。
 * 初始画质/帧率由 query 参数给出（scale / fps / quality），连接后可继续发送 config 调整。
 */
async function handleComputerLiveUpgrade(
  req: http.IncomingMessage,
  socket: import("node:stream").Duplex,
  head: Buffer,
  wss: WebSocketServer,
  auth: AuthService,
  manager: BotManager,
): Promise<void> {
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    socket.destroy();
    return;
  }
  if (url.pathname !== "/api/computer/live/ws") {
    socket.destroy();
    return;
  }
  const reject = (code: number, reason: string): void => {
    socket.write(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  };
  if (!auth.isAuthorized(req.headers.cookie)) {
    reject(401, "Unauthorized");
    return;
  }
  if (!auth.originAllowed(req.headers.origin)) {
    reject(403, "Forbidden");
    return;
  }
  let botId: string;
  try {
    botId = resolveBotId(url.searchParams.get("botId") ?? "");
  } catch {
    reject(404, "Not Found");
    return;
  }
  const numberOrUndefined = (name: string): number | undefined => {
    const raw = url.searchParams.get(name);
    if (raw === null || raw.trim() === "") return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  };
  const rawCodec = url.searchParams.get("codec");
  const config = normalizeLiveConfig({
    scale: numberOrUndefined("scale"),
    fps: numberOrUndefined("fps"),
    quality: numberOrUndefined("quality"),
    ...(rawCodec === "jpeg" || rawCodec === "h264" || rawCodec === "vp8"
      ? { codec: rawCodec }
      : {}),
  });
  wss.handleUpgrade(req, socket, head, (ws) => {
    void runComputerLiveSocket(ws, manager, botId, config);
  });
}

/** 实时桌面 WS 生命周期：能力检测 → 打开常驻流 → 推送二进制帧 / 转发接管输入 */
async function runComputerLiveSocket(
  ws: WebSocket,
  manager: BotManager,
  botId: string,
  config: ReturnType<typeof normalizeLiveConfig>,
): Promise<void> {
  const sendJson = (message: ComputerLiveServerMessage): void => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
  };
  let session: Awaited<ReturnType<BotManager["computerLiveSession"]>> | undefined;
  let lastStreamError: string | null = null;
  try {
    // 面板刚打开时已做过能力检测；WS 重连直接复用缓存结果，避免每次重连都等远端自检
    const capability = await manager.computerLiveCapability(botId, { allowStale: true });
    if (!capability.supported) {
      sendJson({
        type: "error",
        fatal: true,
        message: capability.reason ?? "当前环境不支持远程桌面",
      });
      ws.close(1011);
      return;
    }
    if (ws.readyState !== ws.OPEN) return;
    session = await manager.computerLiveSession(botId, config, {
      onFrame: (frame) => {
        if (ws.readyState !== ws.OPEN) return;
        if (frame.meta.clipboard !== undefined) {
          // 远端剪贴板变化走文本消息，不占用画面帧通道
          sendJson({ type: "clipboard", text: frame.meta.clipboard });
          return;
        }
        // 客户端处理不过来时丢帧，避免积压让延迟越滚越大：最多积压约两帧
        if (ws.bufferedAmount > Math.max(64_000, frame.data.length * 2)) return;
        try {
          ws.send(encodeLiveFrameBinary(frame.meta, frame.data));
        } catch {
          // 连接正在关闭
        }
      },
      onError: (message) => {
        lastStreamError = message;
        sendJson({ type: "error", message });
      },
      onClose: () => {
        sendJson({
          type: "error",
          fatal: true,
          message: lastStreamError ?? "实时画面流已结束，请重新打开面板",
        });
        try {
          ws.close();
        } catch {
          // 已关闭
        }
      },
    });
    if (ws.readyState !== ws.OPEN) {
      // 打开常驻流期间客户端已断开：立刻回收，避免遗留推流子进程
      session.close();
      session = undefined;
      return;
    }
    // 先挂断开监听再宣告 ready，避免客户端在 ready 后立刻关闭时漏掉清理
    ws.on("close", () => {
      session?.close();
      session = undefined;
    });
    ws.on("error", () => {
      session?.close();
      session = undefined;
    });
    sendJson({ type: "ready", capability });
  } catch (error) {
    sendJson({
      type: "error",
      fatal: true,
      message: error instanceof Error ? error.message : String(error),
    });
    try {
      ws.close();
    } catch {
      // 已关闭
    }
    return;
  }
  ws.on("message", (raw) => {
    if (!session) return;
    let message: ComputerLiveClientMessage;
    try {
      message = JSON.parse(raw.toString()) as ComputerLiveClientMessage;
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    if (message.type === "config") {
      session.configure({
        ...(message.scale !== undefined ? { scale: message.scale } : {}),
        ...(message.fps !== undefined ? { fps: message.fps } : {}),
        ...(message.quality !== undefined ? { quality: message.quality } : {}),
        ...(message.codec !== undefined ? { codec: message.codec } : {}),
      });
      return;
    }
    if (message.type === "clipboard") {
      if (typeof message.text === "string") session.setClipboard(message.text);
      return;
    }
    if (message.type === "input") {
      if (!message.event || typeof message.event !== "object") return;
      const result = session.input(message.event);
      if (!result.ok) sendJson({ type: "error", message: result.message ?? "输入被拒绝" });
    }
  });
}

/** WS 连接生命周期：发 opened + 回放，转发 data/resize/restart，断开时退订 */
async function runShellSocket(
  ws: WebSocket,
  manager: BotManager,
  botId: string,
  cols: number,
  rows: number,
): Promise<void> {
  const send = (message: import("@hl/contracts").ShellServerMessage): void => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
  };
  // attachShell 先注册订阅者：这之后到 opened 发出前的实时输出先缓存，
  // 避免 data 抢在 opened 之前到达导致前端还没建好会话就被写入。
  const pending: import("@hl/contracts").ShellServerMessage[] = [];
  let opened = false;
  const subscriber = (message: import("@hl/contracts").ShellServerMessage): void => {
    if (!opened) {
      pending.push(message);
      return;
    }
    send(message);
  };
  const establish = async (): Promise<boolean> => {
    opened = false;
    pending.length = 0;
    try {
      const session = await manager.attachShell(botId, cols, rows, subscriber);
      const replay = manager.shellReplay(botId);
      send({ type: "opened", session, replay });
      opened = true;
      for (const message of pending) send(message);
      pending.length = 0;
      return true;
    } catch (error) {
      send({ type: "error", message: error instanceof Error ? error.message : String(error) });
      return false;
    }
  };

  if (!(await establish())) {
    ws.close();
    return;
  }

  // restart 由会话层广播 opened 给所有订阅者；此标志用于重建期间挡掉本连接的输入。
  // 每个 bot 的重建在会话层串行，多订阅者同时点 restart 只会重建一次。
  let restarting = false;
  ws.on("message", (raw) => {
    let message: import("@hl/contracts").ShellClientMessage;
    try {
      message = JSON.parse(raw.toString()) as import("@hl/contracts").ShellClientMessage;
    } catch {
      return;
    }
    if (message.type === "restart") {
      if (restarting) return;
      restarting = true;
      void manager.restartShell(botId, cols, rows).catch((error) => {
        send({ type: "error", message: error instanceof Error ? error.message : String(error) });
      }).finally(() => {
        restarting = false;
      });
      return;
    }
    if (!opened || restarting) return;
    try {
      if (message.type === "data") manager.writeShell(botId, message.data);
      else if (message.type === "resize") manager.resizeShell(botId, message.cols, message.rows);
    } catch (error) {
      send({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  });
  ws.on("close", () => manager.detachShell(botId, subscriber));
  ws.on("error", () => manager.detachShell(botId, subscriber));
}

/** 从请求体构造远端连接；注册表 sanitize 会进一步校验 */
function remoteConnectionFromBody(body: Record<string, unknown>): import("@hl/contracts").RemoteConnection {
  const str = (key: string): string => (typeof body[key] === "string" ? (body[key] as string) : "");
  const auth = str("auth");
  const port = typeof body.port === "number" ? body.port : Number(body.port);
  return {
    id: str("id"),
    name: str("name"),
    host: str("host"),
    port: Number.isFinite(port) ? port : 22,
    user: str("user"),
    auth: auth === "privateKey" || auth === "agent" ? auth : "password",
    ...(str("credentialRef") ? { credentialRef: str("credentialRef") } : {}),
    ...(str("passphraseRef") ? { passphraseRef: str("passphraseRef") } : {}),
    ...(typeof body.timeoutSeconds === "number"
      ? { timeoutSeconds: body.timeoutSeconds }
      : {}),
    ...(typeof body.createdAt === "number" ? { createdAt: body.createdAt } : {}),
  };
}

async function subscribeSse(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  botId: string,
  url: URL,
  manager: BotManager,
  auth: AuthService,
  rooms?: RoomManager,
): Promise<void> {
  const afterRaw = url.searchParams.get("after");
  const after = afterRaw === null ? undefined : Number(afterRaw);
  const includeHost = url.searchParams.get("host") === "1";
  const pending: Array<ServerEvent | HostEvent> = [];
  let ready = false;

  const write = (event: ServerEvent | HostEvent): void => {
    if (!ready) {
      pending.push(event);
      return;
    }
    if (res.writableEnded) return;
    const seq = "seq" in event ? event.seq : undefined;
    if (seq !== undefined) res.write("id: " + seq + "\n");
    res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
  };

  // M2：校验 principal 对该 bot 的可见性（写 SSE 头之前）
  const principal = auth.authenticate(req.headers.cookie);
  const botOwner = await manager.getBotOwner(botId);
  if (!canAccessBot(botOwner, principal)) {
    sendError(res, new HttpError(principal ? 403 : 401, principal ? "FORBIDDEN" : "UNAUTHENTICATED", "bot not visible"));
    return;
  }
  // 先确认 session 存在再写 SSE 头，避免 404 时已经发出 200
  const unsubscribe = await manager.subscribe(botId, after, write);
  const visibleHostIds = includeHost ? await visibleBotIdsForManager(manager, principal) : undefined;
  const unsubscribeHost = includeHost
    ? manager.subscribeHostEvents((event) => {
        if (rooms && isRoomScopedHostEvent(event)) {
          const owner =
            (event as { ownerUserId?: string }).ownerUserId ??
            (event.roomId ? rooms.getRoomRecord(event.roomId)?.ownerUserId : undefined);
          if (!rooms.canAccessOwner(owner, principal)) return;
          write(event);
          return;
        }
        if (canReceiveHostEvent(principal, event, visibleHostIds)) write(event);
      })
    : null;
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  // SSE 是逐条小消息：关闭 Nagle 并立即刷出响应头，减少手机网络下的首字延迟
  res.socket?.setNoDelay(true);
  res.flushHeaders();
  res.write(": connected\n\n");
  ready = true;
  for (const event of pending) write(event);
  pending.length = 0;

  const heartbeat = setInterval(() => {
    // 用可解析事件而非注释：客户端据此判断连接是否仍活着
    if (!res.writableEnded) res.write("event: ping\ndata: {}\n\n");
  }, 15_000);
  heartbeat.unref?.();

  const cleanup = (): void => {
    clearInterval(heartbeat);
    unsubscribe();
    unsubscribeHost?.();
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
}

function isRoomScopedHostEvent(event: HostEvent): event is Extract<HostEvent, { roomId: string }> {
  return (
    event.type === "room.changed" ||
    event.type === "room.timeline" ||
    event.type === "room.turn.delta" ||
    event.type === "room.approval" ||
    ((event.type === "approval.requested" || event.type === "approval.resolved") && typeof event.roomId === "string")
  );
}

/** host 级 SSE（W2a）：多标签页同步 Bot/Inbox 变化，不传 transcript */
async function subscribeHostEvents(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  manager: BotManager,
  auth: AuthService,
  rooms?: RoomManager,
): Promise<void> {
  const principal = auth.authenticate(req.headers.cookie);
  const visibleBotIds = await visibleBotIdsForManager(manager, principal);
  const pending: HostEvent[] = [];
  let ready = false;
  const write = (event: HostEvent): void => {
    // 群聊事件按房间归属过滤；删除事件没有房间记录了，用事件携带的 ownerUserId 兜底。
    if (rooms) {
      const roomScoped =
        event.type.startsWith("room.") ||
        ((event.type === "approval.requested" || event.type === "approval.resolved") &&
          typeof (event as { roomId?: string }).roomId === "string");
      if (roomScoped) {
        const roomId = (event as { roomId?: string }).roomId;
        const owner =
          (event as { ownerUserId?: string }).ownerUserId ??
          (roomId ? rooms.getRoomRecord(roomId)?.ownerUserId : undefined);
        if (!rooms.canAccessOwner(owner, principal)) return;
        // 房间事件已按房间归属校验，继续走统一的 pending/发送流程（不再受 Bot 归属过滤）。
        if (!ready) {
          pending.push(event);
          return;
        }
        if (res.writableEnded) return;
        res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
        return;
      }
    }
    if (!canReceiveHostEvent(principal, event, visibleBotIds)) return; // 按租户归属过滤
    if (!ready) {
      pending.push(event);
      return;
    }
    if (res.writableEnded) return;
    res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
  };
  const unsubscribe = manager.subscribeHostEvents(write);
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.socket?.setNoDelay(true);
  res.flushHeaders();
  res.write(": connected\n\n");
  ready = true;
  for (const event of pending) write(event);
  pending.length = 0;
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(": ping\n\n");
  }, 15_000);
  heartbeat.unref?.();
  const cleanup = (): void => {
    clearInterval(heartbeat);
    unsubscribe();
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
}

async function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) {
      throw new HttpError(413, "UPLOAD_TOO_LARGE", "attachment exceeds " + Math.round(limit / (1024 * 1024)) + " MB");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function readRawBody(req: http.IncomingMessage, limit = 50 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new HttpError(413, "ARCHIVE_TOO_LARGE", "模板包超过 50MB");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(
  req: http.IncomingMessage,
  limit = 1_024_000,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new HttpError(413, "INVALID_INPUT", "request body too large");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpError(422, "INVALID_INPUT", "body must be a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(422, "INVALID_INPUT", "invalid JSON body");
  }
}

const COMPRESSIBLE_TYPE = /^(?:text\/|application\/(?:javascript|json|manifest\+json|xml)|image\/svg\+xml)/;
const STATIC_COMPRESSION_LIMIT = 64;
const staticCompressionCache = new Map<string, { encoding: "br" | "gzip"; body: Buffer }>();

function isCompressibleContentType(contentType: string): boolean {
  return COMPRESSIBLE_TYPE.test(contentType);
}

/** 解析 Accept-Encoding 并选择传输编码；q=0 视为拒绝，* 作为兜底 */
function pickEncoding(
  req: http.IncomingMessage | undefined,
  allowBrotli = true,
): "br" | "gzip" | null {
  const raw = req?.headers["accept-encoding"];
  const header = (Array.isArray(raw) ? raw.join(",") : raw ?? "").toLowerCase();
  if (!header) return null;
  let br = 0;
  let gzipQ = 0;
  for (const part of header.split(",")) {
    const [namePart, ...params] = part.trim().split(";");
    const name = namePart?.trim();
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const [key, value] = param.trim().split("=");
      if (key === "q" && value !== undefined) {
        const parsed = Number(value);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (q <= 0) continue;
    if (name === "br") br = Math.max(br, q);
    else if (name === "gzip" || name === "x-gzip") gzipQ = Math.max(gzipQ, q);
    else if (name === "*") {
      br = Math.max(br, q);
      gzipQ = Math.max(gzipQ, q);
    }
  }
  if (allowBrotli && br > 0) return "br";
  if (gzipQ > 0) return "gzip";
  return null;
}

function compressBuffer(data: Buffer, encoding: "br" | "gzip"): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const done = (error: Error | null, result: Buffer): void => {
      if (error) reject(error);
      else resolve(result);
    };
    if (encoding === "br") {
      brotliCompress(
        data,
        {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: data.length,
          },
        },
        done,
      );
      return;
    }
    gzip(data, { level: 6 }, done);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  const req = (res as http.ServerResponse & { req?: http.IncomingMessage }).req;
  if (payload.length >= 1024 && pickEncoding(req, false)) {
    // 大快照 / 列表在手机网络下体积明显；同步 gzip 保持调用方无需改成异步
    const compressed = gzipSync(payload, { level: 6 });
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Encoding": "gzip",
      Vary: "Accept-Encoding",
      "Content-Length": compressed.length,
    });
    res.end(compressed);
    return;
  }
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function sendError(res: http.ServerResponse, error: unknown): void {
  if (!(error instanceof HttpError)) console.error("request error", error);
  const httpError =
    error instanceof HttpError ? error : new HttpError(500, "INTERNAL", "internal error");
  const body: ApiErrorBody = {
    error: {
      code: httpError.code,
      message: httpError.message,
      ...(httpError.retryable === undefined ? {} : { retryable: httpError.retryable }),
    },
  };
  if (httpError.retryAfter !== undefined) {
    res.setHeader("Retry-After", String(httpError.retryAfter));
  }
  sendJson(res, httpError.status, body);
}

async function serveStatic(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  staticDir: string,
): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendError(res, new HttpError(405, "METHOD_NOT_ALLOWED", "method not allowed"));
    return;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    sendError(res, new HttpError(400, "INVALID_INPUT", "invalid path"));
    return;
  }
  const relative = decoded.replace(/^\/+/, "");
  const target = path.resolve(staticDir, relative || "index.html");
  if (!target.startsWith(staticDir + path.sep) && target !== path.join(staticDir, "index.html")) {
    sendError(res, new HttpError(403, "FORBIDDEN", "path outside static root"));
    return;
  }
  try {
    const info = await stat(target);
    if (!info.isFile()) throw new Error("not a file");
    await sendFile(req, res, target);
    return;
  } catch {
    // fall through to SPA fallback
  }
  try {
    await sendFile(req, res, path.join(staticDir, "index.html"));
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("hl-web UI is not built. Run pnpm web:build or use the Vite dev server.\n");
  }
}

async function sendFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  file: string,
): Promise<void> {
  const info = await stat(file);
  const contentType = mimeType(file);
  const baseName = path.basename(file).toLowerCase();
  const cacheControl =
    file.endsWith("index.html") ||
    baseName === "sw.js" ||
    baseName === "manifest.webmanifest"
      ? "no-cache"
      : baseName === "apple-touch-icon.png" || baseName === "favicon.png"
        ? "public, max-age=3600"
        : "public, max-age=31536000, immutable";
  const contentSecurityPolicy =
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ws: wss:; media-src 'self' blob:; worker-src 'self' blob:";
  // 前端产物是几 MB 的文本资源：压缩后再发给手机，否则局域网/隧道下首屏会被拖得很慢
  const compressible =
    isCompressibleContentType(contentType) &&
    info.size >= 1024 &&
    info.size <= 16 * 1024 * 1024;
  const encoding = compressible ? pickEncoding(req) : null;
  if (encoding) {
    const cacheKey = `${file}|${info.size}|${Math.trunc(info.mtimeMs)}|${encoding}`;
    let entry = staticCompressionCache.get(cacheKey);
    if (!entry) {
      const raw = await readFile(file);
      entry = { encoding, body: await compressBuffer(raw, encoding) };
      if (staticCompressionCache.size >= STATIC_COMPRESSION_LIMIT) {
        const oldest = staticCompressionCache.keys().next().value;
        if (oldest !== undefined) staticCompressionCache.delete(oldest);
      }
      staticCompressionCache.set(cacheKey, entry);
    }
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": entry.body.length,
      "Content-Encoding": encoding,
      Vary: "Accept-Encoding",
      "Cache-Control": cacheControl,
      "Content-Security-Policy": contentSecurityPolicy,
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(entry.body);
    return;
  }
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": info.size,
    ...(compressible ? { Vary: "Accept-Encoding" } : {}),
    "Cache-Control": cacheControl,
    "Content-Security-Policy": contentSecurityPolicy,
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(file).pipe(res);
}

/** 工作区文件下载：同名文件直接以附件返回，避免浏览器预览二进制 */
async function sendWorkspaceDownload(
  res: http.ServerResponse,
  file: { path: string; name: string; size: number; bytes?: Buffer },
): Promise<void> {
  const ascii = file.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  res.writeHead(200, {
    "Content-Type": mimeType(file.path),
    "Content-Length": file.bytes?.length ?? file.size,
    "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    "Cache-Control": "no-store",
  });
  if (file.bytes) {
    res.end(file.bytes);
    return;
  }
  const stream = createReadStream(file.path);
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

/** 从工作区文件提取正文（docx / xlsx / PDF / 文本），供不支持直接内嵌的格式预览 */
async function sendWorkspaceExtractedText(
  res: http.ServerResponse,
  file: { path: string; name: string; size: number; bytes?: Buffer },
): Promise<void> {
  if (file.size > 16 * 1024 * 1024) throw new HttpError(413, "PAYLOAD_TOO_LARGE", "file too large to preview");
  const data = file.bytes ?? await readFile(file.path);
  const text = extractWorkspaceText(data, file.path);
  res.writeHead(200, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(text);
}

/** 工作区文件内容预览：内联返回，供页面内产物窗口展示 */
async function sendWorkspaceContent(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  file: { path: string; name: string; size: number; bytes?: Buffer },
): Promise<void> {
  const contentType = mimeType(file.path);
  const headers: Record<string, string | number> = {
    "Content-Type": contentType,
    "Content-Length": file.bytes?.length ?? file.size,
    "Content-Disposition": "inline",
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  };
  // 内联 HTML/SVG 可能带脚本，限制为沙箱来源，避免产物直接访问宿主页面数据。
  if (contentType.startsWith("text/html")) {
    headers["Content-Security-Policy"] = "sandbox allow-scripts";
  } else if (contentType.startsWith("image/svg+xml")) {
    headers["Content-Security-Policy"] = "sandbox";
  }
  const size = file.bytes?.length ?? file.size;
  const range = parseByteRange(req.headers.range, size);
  let start = 0;
  let end = Math.max(0, size - 1);
  if (range) {
    start = range.start;
    end = range.end;
    headers["Content-Length"] = end - start + 1;
    headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    res.writeHead(206, headers);
  } else {
    res.writeHead(200, headers);
  }
  if (file.bytes) {
    res.end(size > 0 ? file.bytes.subarray(start, end + 1) : file.bytes);
    return;
  }
  const stream = createReadStream(file.path, file.size > 0 ? { start, end } : {});
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

/** 解析 Range: bytes=start-end / bytes=start- / bytes=-suffix */
function parseByteRange(raw: string | undefined, size: number): { start: number; end: number } | null {
  if (!raw || !raw.startsWith("bytes=") || size <= 0) return null;
  const spec = raw.slice(6).split(",")[0]?.trim() ?? "";
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match || (!match[1] && !match[2])) return null;
  let start: number;
  let end: number;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return null;
    end = Math.min(end, size - 1);
  }
  return { start, end };
}

function mimeType(file: string): string {
  const ext = path.extname(file).toLowerCase();
  switch (ext) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".md":
      return "text/markdown; charset=utf-8";
    case ".txt":
    case ".log":
    case ".hex":
    case ".py":
    case ".sh":
      return "text/plain; charset=utf-8";
    case ".csv":
      return "text/csv; charset=utf-8";
    case ".yaml":
    case ".yml":
      return "text/yaml; charset=utf-8";
    case ".pcap":
    case ".pcapng":
      return "application/vnd.tcpdump.pcap";
    case ".pdf":
      return "application/pdf";
    case ".zip":
      return "application/zip";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".mp4":
      return "video/mp4";
    case ".webm":
      return "video/webm";
    case ".mov":
      return "video/quicktime";
    case ".m4v":
      return "video/x-m4v";
    case ".webmanifest":
      return "application/manifest+json";
    case ".woff2":
      return "font/woff2";
    default:
      return "application/octet-stream";
  }
}
