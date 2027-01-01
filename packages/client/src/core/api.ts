import type {
  AttachmentView,
  BackgroundTasksView,
  ActionDecision,
  ActionGateMode,
  ActionRequestView,
  ActionPolicyRule,
  ActionPolicyView,
  ActivityEntry,
  BotAvatarStyle,
  BotDetail,
  BotOptionView,
  BotProposalView,
  BotSettingsView,
  BotSummary,
  BotUiDescriptor,
  BotTemplate,
  BrowserSiteAccountInput,
  BrowserSiteAccountView,
  DocumentTextResultView,
  DocumentView,
  JournalRecordInput,
  JournalView,
  PolicyAction,
  SitePlaybookStep,
  SitePlaybookView,
  WebJobStatus,
  WebJobView,
  RemoteBotTemplate,
  RemoteBotCapability,
  TemplateImportPreview,
  TemplateImportResult,
  CheckpointListView,
  CheckpointView,
  CheckpointRestoreView,
  CodeAgentConfigView,
  CodeAgentProviderView,
  CodeAgentProvidersView,
  CodeAgentSettings,
  ConversationSnapshot,
  ConversationHistoryView,
  ComputerCommandResult,
  ComputerDoctorView,
  ComputerInputEvent,
  ComputerLiveCapability,
  ComputerStatusView,
  ComputerTakeoverStatus,
  ComputerUseSettingsView,
  DirectoryListingView,
  InboxView,
  KnowledgeCommitView,
  KnowledgeDocView,
  KnowledgeFolderView,
  KnowledgeSearchResultView,
  KnowledgeSuggestionView,
  KnowledgeView,
  LearningConfigView,
  LearningSkillDraftView,
  LearningTraceDetailView,
  LearningView,
  HomeInfo,
  Matter,
  MatterAnswerInput,
  MatterAnswerResult,
  MatterCreateInput,
  MatterDetailView,
  MatterListView,
  MatterPatchInput,
  TodayView,
  DigestSettingsView,
  ProfileProposalView,
  ProfileSectionView,
  ProfileView,
  MemoryBatchAction,
  MemoryCategoryView,
  MemoryEpisodesView,
  MemoryFactsView,
  MemoryHistoryView,
  MemoryTimelineView,
  MemoryTidyConfigView,
  MemoryTidyView,
  ProactiveConfigView,
  ProactiveSuggestionView,
  ProactiveView,
  McpCatalogEntry,
  McpImportResultView,
  McpImportSourceView,
  McpServerView,
  McpTestResultView,
  RemoteConnection,
  RemoteConnectionTestResult,
  RemoteConnectionView,
  RoomCandidateBot,
  RoomCreateInput,
  RoomPostCreateInput,
  RoomPostCreateResult,
  RoomRootView,
  RoomStopResult,
  RoomSummary,
  RoomTimelineView,
  RoomUpdateInput,
  RoomView,
  ReasoningEffortSetting,
  ScheduledTaskInput,
  ScheduledTaskRunView,
  ScheduleRepeat,
  ScheduledTasksView,
  ScheduledTaskView,
  SearchView,
  SettingsView,
  RuntimeSettingsPatch,
  VoiceSettingsPatch,
  SkillInstallPreviewView,
  UpdateStatusView,
  UsageView,
  WorkspaceGitDiffView,
  WorkspaceGitStatusView,
  WorkspaceInfoView,
  WorkspaceSearchResultView,
  WorkspaceTreeView,
  SkillInstallResultView,
  SkillLibrariesView,
  ConnectorUpdateView,
  ConnectorView,
  SkillSummaryView,
  SkillUpdateView,
  SkillView,
  ModelProvider,
  StartTurnResult,
  TaskView,
  TasksActiveView,
  ErrorStatView,
  ErrorSummaryView,
  TurnMetricView,
  VaultItemView,
  VaultKind,
  WorkflowDefinition,
  WorkflowRunView,
  WorkflowsView,
  VaultProposalView,
  WebMeta,
} from "@hl/contracts";
import type { PluginLeaseResult, PluginView } from "@hl/contracts";
export type { PluginLeaseResult, PluginView } from "@hl/contracts";
import { resolveClientTransport } from "./transport-bridge.ts";
import type { ClientTransportBody } from "./transport-bridge.ts";

export interface PushStatusView {
  ok?: boolean;
  publicKey: string;
  subscriptionCount: number;
}

export interface PushSendResult {
  ok?: boolean;
  sent: number;
  failed: number;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;

  constructor(status: number, code: string, message: string, retryable = false) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

async function responseError(response: Response): Promise<ApiError> {
  let code = "HTTP_" + response.status;
  let message = response.statusText || "request failed";
  let retryable = false;
  try {
    const body = (await response.json()) as {
      error?: { code?: string; message?: string; retryable?: boolean };
    };
    code = body.error?.code ?? code;
    message = body.error?.message ?? message;
    retryable = body.error?.retryable ?? false;
  } catch {
    // keep status text
  }
  return new ApiError(response.status, code, message, retryable);
}

const UNSUPPORTED_TRANSPORT_BODY = Symbol("unsupported-transport-body");

function toClientTransportBody(
  body: RequestInit["body"],
): ClientTransportBody | undefined | typeof UNSUPPORTED_TRANSPORT_BODY {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return body;
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) return body;
  if (typeof Blob !== "undefined" && body instanceof Blob) return body;
  if (body instanceof ArrayBuffer) return body;
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) {
    return body as ReadableStream<Uint8Array>;
  }
  return UNSUPPORTED_TRANSPORT_BODY;
}

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

function isSafeTransportFallback(error: unknown, method: string): boolean {
  if (method === "GET" || method === "HEAD") return true;
  // Request-safe failures that guarantee the transport never sent the request.
  const code = (error as { code?: unknown } | null)?.code;
  return code === "not-connected" || code === "no-adapter" || code === "unsupported";
}

/**
 * Try the installed client transport bridge for `path`. Returns `null` when
 * there is no eligible bridge, the body is unsupported, or a safe fallback to
 * native fetch is allowed (idempotent methods / never-sent requests).
 */
async function transportFetch(
  path: string,
  method: string,
  headers: Headers,
  init?: RequestInit,
): Promise<Response | null> {
  const bridge = resolveClientTransport(path);
  if (!bridge) return null;
  const body = toClientTransportBody(init?.body);
  if (body === UNSUPPORTED_TRANSPORT_BODY) return null;
  try {
    return await bridge.request({
      path,
      method,
      headers: headersToRecord(headers),
      ...(body !== undefined ? { body } : {}),
      ...(init?.signal ? { signal: init.signal } : {}),
    });
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    if (isSafeTransportFallback(error, method)) return null;
    throw error;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set("Accept", "application/json");
  if (init?.body !== undefined) headers.set("Content-Type", "application/json");
  const method = (init?.method ?? "GET").toUpperCase();
  // GET 遇到连接被回收/短暂断网时自动重试一次；写请求不重试，避免重复副作用。
  const attempts = method === "GET" || method === "HEAD" ? 2 : 1;
  let bridgeFailed = false;
  for (let attempt = 0; ; attempt += 1) {
    try {
      let response: Response | null = null;
      if (!bridgeFailed) {
        try {
          response = await transportFetch(path, method, headers, init);
        } catch (error) {
          if (isSafeTransportFallback(error, method)) {
            bridgeFailed = true;
            response = null;
          } else {
            throw error;
          }
        }
      }
      if (!response) {
        response = await fetch(path, {
          credentials: "same-origin",
          ...init,
          headers,
        });
      }
      if (!response.ok) throw await responseError(response);
      if (response.status === 204) return undefined as T;
      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (attempt + 1 < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        continue;
      }
      throw new ApiError(
        0,
        "NETWORK_FAILED",
        "网络连接中断，请确认服务仍在运行，然后重试",
      );
    }
  }
}

/** Raw fetch that prefers the installed client transport and falls back to native fetch. */
async function rawFetch(path: string, init?: RequestInit): Promise<Response> {
  const method = (init?.method ?? "GET").toUpperCase();
  const headers = new Headers(init?.headers);
  let response: Response | null = null;
  try {
    response = await transportFetch(path, method, headers, init);
  } catch (error) {
    if (!isSafeTransportFallback(error, method)) throw error;
  }
  if (response) return response;
  return fetch(path, {
    credentials: "same-origin",
    ...init,
  });
}

function botPath(botId: string): string {
  return "/api/bots/" + encodeURIComponent(botId);
}

export interface MemoryCommit {
  hash: string;
  subject: string;
  date: string;
}

/** 工作面板的轻量缓存：SWR 语义 + 请求去重，远端文件/目录打开后二次访问即时显示。 */
const WORKSPACE_CACHE_TTL = 20_000;
interface WorkspaceCacheEntry<T> {
  at: number;
  value?: T;
  pending?: Promise<T>;
}
const workspaceCache = new Map<string, WorkspaceCacheEntry<unknown>>();
const workspaceCacheKey = (ns: string, ...parts: string[]): string =>
  ns + "\u0000" + parts.join("\u0000");

async function cachedWorkspaceValue<T>(key: string, loader: () => Promise<T>): Promise<T> {
  const entry = workspaceCache.get(key) as WorkspaceCacheEntry<T> | undefined;
  if (entry?.value !== undefined && Date.now() - entry.at < WORKSPACE_CACHE_TTL) {
    return entry.value;
  }
  if (entry?.pending) return entry.pending;
  const pending = loader().then(
    (value) => {
      workspaceCache.set(key, { at: Date.now(), value });
      return value;
    },
    (error: unknown) => {
      if (entry?.value !== undefined) workspaceCache.set(key, entry);
      else workspaceCache.delete(key);
      throw error;
    },
  );
  workspaceCache.set(key, {
    at: entry?.at ?? 0,
    ...(entry?.value !== undefined ? { value: entry.value } : {}),
    pending,
  });
  return pending;
}

function invalidateWorkspaceCache(prefix: string): void {
  for (const key of workspaceCache.keys()) {
    if (key.startsWith(prefix)) workspaceCache.delete(key);
  }
}

export const api = {
  meta: (): Promise<WebMeta> => request<WebMeta>("/api/meta"),
  bots: (): Promise<BotSummary[]> => request<BotSummary[]>("/api/bots"),
  archivedBots: (): Promise<BotSummary[]> => request<BotSummary[]>("/api/bots/archived"),
  archiveBot: (botId: string): Promise<{ id: string; status: string; disabledScheduledTasks: number; disabledWorkflows: number }> =>
    request(`/api/bots/${encodeURIComponent(botId)}/archive`, { method: "POST" }),
  restoreBot: (botId: string): Promise<{ id: string; status: string }> =>
    request(`/api/bots/${encodeURIComponent(botId)}/restore`, { method: "POST" }),
  deleteBot: (botId: string): Promise<{
    id: string;
    deletedScheduledTasks: number;
    deletedWorkflows: number;
    deletedVaultItems: number;
    discardedProposals: number;
    workspaceUntouched: string | null;
  }> => request(`/api/bots/${encodeURIComponent(botId)}/delete`, { method: "POST" }),
  createBot: (input: {
    name: string;
    id?: string;
    purpose?: string;
    group?: string;
    specialties?: string[];
    avatar?: BotAvatarStyle;
    templateId?: string;
  }): Promise<BotSummary & { templateWarnings?: string[] }> =>
    request<BotSummary>("/api/bots", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  bot: (botId: string): Promise<BotDetail> => request<BotDetail>(botPath(botId)),
  conversation: (botId: string, limit = 50, before?: string): Promise<ConversationSnapshot> => {
    const query = "?limit=" + limit + (before ? "&before=" + encodeURIComponent(before) : "");
    return request<ConversationSnapshot>(botPath(botId) + "/conversation" + query);
  },
  resetConversation: (botId: string, archive = true): Promise<ConversationSnapshot> =>
    request<ConversationSnapshot>(botPath(botId) + "/conversation/reset", {
      method: "POST",
      body: JSON.stringify({ archive }),
    }),
  compactConversation: (botId: string): Promise<{
    ok: boolean;
    before?: number;
    after?: number;
    summaryChars?: number;
    message?: string;
  }> => request(botPath(botId) + "/conversation/compact", { method: "POST" }),
  conversationHistory: (
    botId: string,
    limit = 50,
    before?: number,
  ): Promise<ConversationHistoryView> => {
    const query =
      "?limit=" + limit + (before === undefined ? "" : "&before=" + encodeURIComponent(before));
    return request<ConversationHistoryView>(botPath(botId) + "/history" + query);
  },
  search: (query: string, botId?: string, limit = 6): Promise<SearchView> => {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    if (botId) params.set("botId", botId);
    return request<SearchView>("/api/search?" + params.toString());
  },
  startTurn: (
    botId: string,
    input: string,
    clientTurnId: string,
    attachments?: AttachmentView[],
    options?: { steerTurnId?: string; forceNew?: boolean },
  ): Promise<StartTurnResult> =>
    request<StartTurnResult>(botPath(botId) + "/turns", {
      method: "POST",
      body: JSON.stringify({
        input,
        clientTurnId,
        attachments,
        steerTurnId: options?.steerTurnId,
        forceNew: options?.forceNew,
      }),
    }),
  replayTurn: (
    botId: string,
    turnId: string,
    input: string,
    clientTurnId: string,
    attachments?: AttachmentView[],
  ): Promise<StartTurnResult> =>
    request<StartTurnResult>(
      botPath(botId) + "/turns/" + encodeURIComponent(turnId) + "/replay",
      {
        method: "POST",
        body: JSON.stringify({ input, clientTurnId, attachments }),
      },
    ),
  upload: async (botId: string, file: File): Promise<AttachmentView> => {
    const response = await rawFetch(
      botPath(botId) + "/uploads?name=" + encodeURIComponent(file.name || "file"),
      {
        method: "POST",
        credentials: "same-origin",
        headers: {
          Accept: "application/json",
          "Content-Type": file.type || "application/octet-stream",
        },
        body: file,
      },
    );
    if (!response.ok) throw await responseError(response);
    return (await response.json()) as AttachmentView;
  },
  /** 附件地址：variant="preview" 时由 host 按需生成 1600px webp 预览（聊天内嵌显示用），原图仍走默认地址 */
  attachmentUrl: (botId: string, path: string, variant?: "preview"): string =>
    botPath(botId) +
    "/uploads?path=" +
    encodeURIComponent(path) +
    (variant === "preview" ? "&variant=preview" : ""),
  /** 工作区产物内联预览地址（图片 / HTML / PDF 直接嵌入页面） */
  workspaceContentUrl: (botId: string, path: string): string =>
    botPath(botId) + "/workspace/content?path=" + encodeURIComponent(path.replace(/\\/g, "/")),
  /** 读取工作区产物的文本内容（txt / md / json / log 等） */
  workspaceText: (botId: string, path: string): Promise<string> =>
    cachedWorkspaceValue(workspaceCacheKey("text", botId, path), async () => {
      const response = await rawFetch(api.workspaceContentUrl(botId, path), {
        credentials: "same-origin",
      });
      if (!response.ok) {
        throw new ApiError(response.status, "WORKSPACE_CONTENT", "workspace file not found");
      }
      return await response.text();
    }),
  /** 悬停文件行时后台预热，点击时直接从缓存显示 */
  prefetchWorkspaceText: (botId: string, path: string): void => {
    void api.workspaceText(botId, path).catch(() => undefined);
  },
  /** 工作区产物下载地址 */
  workspaceDownloadUrl: (botId: string, path: string): string =>
    botPath(botId) + "/workspace/file?path=" + encodeURIComponent(path.replace(/\\/g, "/")),
  /** 把本机文件导入到 Bot 工作区（桌面端“用本程序打开”） */
  importWorkspaceFile: (
    botId: string,
    name: string,
    content: string,
  ): Promise<{ path: string; name: string; bytes: number }> =>
    request<{ path: string; name: string; bytes: number }>(
      botPath(botId) + "/workspace/import",
      { method: "POST", body: JSON.stringify({ name, content }) },
    ),
  /** 保存文本到工作区产物文件 */
  saveWorkspaceText: async (
    botId: string,
    path: string,
    content: string,
  ): Promise<{ path: string; bytes: number }> => {
    const saved = await request<{ path: string; bytes: number }>(
      botPath(botId) + "/workspace/content?path=" + encodeURIComponent(path.replace(/\\/g, "/")),
      { method: "PUT", body: JSON.stringify({ content }) },
    );
    invalidateWorkspaceCache(workspaceCacheKey("text", botId, path));
    invalidateWorkspaceCache(workspaceCacheKey("extract", botId, path));
    return saved;
  },
  /** 工作面板：工作区概要（名称），供空状态展示 */
  workspaceInfo: (botId: string): Promise<WorkspaceInfoView> =>
    request<WorkspaceInfoView>(botPath(botId) + "/workspace/info"),
  /** 工作面板：列出指定目录下的真实条目（按需加载，缓存 20s） */
  workspaceTree: (botId: string, dirPath = ""): Promise<WorkspaceTreeView> =>
    cachedWorkspaceValue(workspaceCacheKey("tree", botId, dirPath), () =>
      request<WorkspaceTreeView>(
        botPath(botId) + "/workspace/tree?path=" + encodeURIComponent(dirPath),
      ),
    ),
  /** 悬停目录时后台预热，展开时直接显示 */
  prefetchWorkspaceTree: (botId: string, dirPath: string): void => {
    void api.workspaceTree(botId, dirPath).catch(() => undefined);
  },
  /** 工作面板：按文件名跨目录搜索 */
  workspaceSearch: (botId: string, query: string): Promise<WorkspaceSearchResultView> =>
    request<WorkspaceSearchResultView>(
      botPath(botId) + "/workspace/search?q=" + encodeURIComponent(query),
    ),
  /** 工作面板：工作区 Git 分支与未提交改动 */
  workspaceGitStatus: (botId: string): Promise<WorkspaceGitStatusView> =>
    request<WorkspaceGitStatusView>(botPath(botId) + "/workspace/git-status"),
  /** 审阅面板：单个文件的真实 diff */
  workspaceGitDiff: (botId: string, path: string): Promise<WorkspaceGitDiffView> =>
    request<WorkspaceGitDiffView>(
      botPath(botId) + "/workspace/git-diff?path=" + encodeURIComponent(path.replace(/\\/g, "/")),
    ),
  /** 从会话记录里移除产物引用（不删除工作区文件） */
  deleteWorkspaceArtifact: (
    botId: string,
    ownerBotId: string,
    path: string,
  ): Promise<{ removed: number }> =>
    request<{ removed: number }>(
      botPath(botId) +
        "/workspace/artifact?path=" +
        encodeURIComponent(path.replace(/\\/g, "/")) +
        "&owner=" +
        encodeURIComponent(ownerBotId),
      { method: "DELETE" },
    ),
  /** 提取工作区产物的正文（docx / xlsx / PDF 等二进制格式） */
  workspaceExtractText: (botId: string, path: string): Promise<string> =>
    cachedWorkspaceValue(workspaceCacheKey("extract", botId, path), async () => {
      const response = await rawFetch(
        botPath(botId) + "/workspace/extract?path=" + encodeURIComponent(path.replace(/\\/g, "/")),
        { credentials: "same-origin" },
      );
      if (!response.ok) {
        throw new ApiError(response.status, "WORKSPACE_EXTRACT", "workspace file not found");
      }
      return await response.text();
    }),
  cancel: (botId: string, turnId?: string): Promise<{ turnId: string }> =>
    request<{ turnId: string }>(botPath(botId) + "/cancel", {
      method: "POST",
      body: turnId ? JSON.stringify({ turnId }) : undefined,
    }),
  toolOutput: async (botId: string, callId: string): Promise<string> => {
    const response = await rawFetch(
      botPath(botId) + "/tools/" + encodeURIComponent(callId),
      { credentials: "same-origin" },
    );
    if (!response.ok) throw new ApiError(response.status, "TOOL_OUTPUT", "tool output not found");
    return await response.text();
  },
  /** 执行详情按需读取思考过程：快照和历史页都不再携带这段内容 */
  turnThinking: async (botId: string, turnId: string): Promise<string> => {
    const result = await request<{ thinking: string }>(
      botPath(botId) + "/turns/" + encodeURIComponent(turnId) + "/thinking",
    );
    return result.thinking;
  },
  settings: (): Promise<SettingsView> => request<SettingsView>("/api/settings"),
  /** 全局用量看板：按天、模型和 Bot 聚合 token 与预估费用 */
  usage: (days = 30): Promise<UsageView> =>
    request<UsageView>("/api/usage?days=" + encodeURIComponent(String(days))),
  /** 本地可观测数据：宿主日志 / 按轮指标 / 结构化错误 / 执行手日志 */
  diagnostics: {
    logs: (options: {
      limit?: number;
      sinceMinutes?: number;
      event?: string;
      botId?: string;
    } = {}): Promise<{ entries: Array<Record<string, unknown>> }> =>
      request(
        "/api/diagnostics?" +
          new URLSearchParams({
            source: "host",
            limit: String(options.limit ?? 50),
            ...(options.sinceMinutes ? { sinceMinutes: String(options.sinceMinutes) } : {}),
            ...(options.event ? { event: options.event } : {}),
            ...(options.botId ? { botId: options.botId } : {}),
          }).toString(),
      ),
    turns: (options: {
      limit?: number;
      botId?: string;
      sinceMinutes?: number;
    } = {}): Promise<{ turns: TurnMetricView[] }> =>
      request(
        "/api/diagnostics?" +
          new URLSearchParams({
            source: "turn",
            limit: String(options.limit ?? 50),
            ...(options.botId ? { botId: options.botId } : {}),
            ...(options.sinceMinutes ? { sinceMinutes: String(options.sinceMinutes) } : {}),
          }).toString(),
      ),
    errors: (options: {
      limit?: number;
      botId?: string;
      code?: string;
      sinceMinutes?: number;
    } = {}): Promise<{ summary: ErrorSummaryView; recent: ErrorStatView[] }> =>
      request(
        "/api/diagnostics?" +
          new URLSearchParams({
            source: "error",
            limit: String(options.limit ?? 50),
            ...(options.botId ? { botId: options.botId } : {}),
            ...(options.code ? { code: options.code } : {}),
            ...(options.sinceMinutes ? { sinceMinutes: String(options.sinceMinutes) } : {}),
          }).toString(),
      ),
    code: (options: {
      botId?: string;
      taskId?: string;
    } = {}): Promise<{
      runs: Array<{ taskId: string; updatedAt: number; bytes: number }>;
      taskId?: string;
      log: string | null;
    }> =>
      request(
        "/api/diagnostics?" +
          new URLSearchParams({
            source: "code",
            ...(options.botId ? { botId: options.botId } : {}),
            ...(options.taskId ? { taskId: options.taskId } : {}),
          }).toString(),
      ),
    toolOutputs: (options: { botId?: string; limit?: number } = {}): Promise<{
      outputs: Array<{
        turnId: string;
        callId: string;
        name: string;
        state: string;
        summary: string;
        at: number;
        output: string;
      }>;
    }> =>
      request(
        "/api/diagnostics?" +
          new URLSearchParams({
            source: "tool",
            limit: String(options.limit ?? 20),
            ...(options.botId ? { botId: options.botId } : {}),
          }).toString(),
      ),
  },
  /** 列出指定目录下的子目录，供 Web 端目录选择弹窗使用 */
  directories: (
    target: string,
    env: "windows" | "wsl" | "remote" = "windows",
    connectionId?: string,
  ): Promise<DirectoryListingView> =>
    request<DirectoryListingView>(
      "/api/directories?path=" +
        encodeURIComponent(target) +
        "&env=" +
        env +
        (connectionId ? "&connectionId=" + encodeURIComponent(connectionId) : ""),
    ),
  updateSettings: (input: {
    models?: Array<{
      name: string;
      provider: ModelProvider;
      model: string;
      baseUrl: string;
      apiKey?: string;
      /** 401 时自动切换的备用 key 的 vault 引用（vault://...）；空字符串清除 */
      fallbackApiKeyRef?: string;
      supportsImages?: boolean;
      supportsVideo?: boolean;
      videoTransport?: "auto" | "openai-video-url" | "gemini-files" | "none";
      videoMaxBytes?: number;
      contextWindow?: number;
      pricing?: { inputPerMillion: number; outputPerMillion: number };
    }>;
    model?: string;
    fallbackModel?: string;
    fastModel?: string;
    defaultMaxSteps?: number;
    defaultMaxToolCalls?: number;
    defaultWorkspace?: string;
    defaultWorkspaceEnv?: "windows" | "wsl" | "remote";
    defaultWorkspaceConnectionId?: string;
    hostName?: string;
    uiFontSize?: "sm" | "md" | "lg";
    uiTheme?: "light" | "dark" | "system";
    computer?: Partial<ComputerUseSettingsView>;
    voice?: VoiceSettingsPatch;
    runtime?: RuntimeSettingsPatch;
  }): Promise<SettingsView> =>
    request<SettingsView>("/api/settings", {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  /** 语音设置测试：用已保存配置试听 TTS（返回音频与探测到的流式模式） */
  testVoiceTts: (input: { text?: string }): Promise<{
    audioBase64: string;
    mime: string;
    format: string;
    sampleRate?: number;
    mode?: string;
  }> =>
    request("/api/voice/test/tts", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  /** 语音设置测试：用已保存配置转写一段音频 */
  testVoiceStt: (input: {
    audioBase64: string;
    mime?: string;
    filename?: string;
  }): Promise<{ text: string }> =>
    request("/api/voice/test/stt", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  /** 电脑操作：运行状态（当前 Bot 的批准与急停） */
  computerStatus: (botId: string): Promise<ComputerStatusView> =>
    request<ComputerStatusView>("/api/computer/status?botId=" + encodeURIComponent(botId)),
  /** 电脑操作 /computer 命令：批准、撤销，或在已批准时恢复急停 */
  computerCommand: (botId: string): Promise<ComputerCommandResult> =>
    request<ComputerCommandResult>("/api/computer/command", {
      method: "POST",
      body: JSON.stringify({ botId }),
    }),
  /** 清除急停标记 */
  computerClearStop: (botId: string): Promise<ComputerStatusView> =>
    request<ComputerStatusView>("/api/computer/clear-stop", {
      method: "POST",
      body: JSON.stringify({ botId }),
    }),
  /** 环境自检：本机 Windows 或某个 Bot 的远端 Linux 桌面（botId 缺省 main） */
  computerDoctor: (botId?: string): Promise<ComputerDoctorView> =>
    request<ComputerDoctorView>(
      botId ? `/api/computer/doctor?botId=${encodeURIComponent(botId)}` : "/api/computer/doctor",
      { method: "POST" },
    ),
  /** 右侧远程桌面：连接前检测目标环境是否支持实时画面与接管；refresh=true 绕过短缓存强制重新探测 */
  computerLive: (botId: string, refresh = false): Promise<ComputerLiveCapability> =>
    request<ComputerLiveCapability>(
      `/api/computer/live?botId=${encodeURIComponent(botId)}` + (refresh ? "&refresh=1" : ""),
    ),
  /** 实时桌面 WebSocket 地址（同源 cookie 鉴权；二进制帧为 HLF1 + 头 + JPEG） */
  computerLiveSocketUrl: (
    botId: string,
    config: { scale?: number; fps?: number; quality?: number; codec?: string } = {},
  ): string => {
    const loc = (globalThis as unknown as { location?: { protocol: string; host: string } })
      .location;
    const protocol = loc?.protocol === "https:" ? "wss:" : "ws:";
    const host = loc?.host ?? "127.0.0.1:8787";
    const params = new URLSearchParams({ botId });
    if (config.scale !== undefined) params.set("scale", String(config.scale));
    if (config.fps !== undefined) params.set("fps", String(config.fps));
    if (config.quality !== undefined) params.set("quality", String(config.quality));
    if (config.codec !== undefined) params.set("codec", String(config.codec));
    return `${protocol}//${host}/api/computer/live/ws?${params.toString()}`;
  },
  /** 远程桌面画面帧地址（二进制 JPEG，需带 cookie）；用 cacheBust 绕过浏览器缓存 */
  computerFrameUrl: (botId: string, scale = 0.5, cacheBust = ""): string =>
    `/api/computer/frame?botId=${encodeURIComponent(botId)}&scale=${scale}` +
    (cacheBust ? `&t=${encodeURIComponent(cacheBust)}` : ""),
  /** 开启 / 释放用户桌面接管会话 */
  computerTakeover: (
    botId: string,
    active: boolean,
  ): Promise<ComputerTakeoverStatus> =>
    request<ComputerTakeoverStatus>("/api/computer/takeover", {
      method: "POST",
      body: JSON.stringify({ botId, active }),
    }),
  /** 转发远程桌面面板的用户输入（需先开启接管） */
  computerInput: (botId: string, event: ComputerInputEvent): Promise<{ ok: true }> =>
    request<{ ok: true }>("/api/computer/input", {
      method: "POST",
      body: JSON.stringify({ botId, event }),
    }),
  pendingApprovals: (): Promise<{ approvals: Array<{
    type: "approval.requested"; id: string; botId: string; tool: string; risk: string;
    input: string; createdAt: number; source?: "tool" | "workflow"; title?: string;
    workflowRunId?: string; stepId?: string; context?: string;
  }> }> => request("/api/approvals"),
  resolveApproval: (id: string, approved: boolean): Promise<{ ok: boolean }> =>
    request("/api/approvals/" + encodeURIComponent(id), {
      method: "POST",
      body: JSON.stringify({ approved }),
    }),
  tasksActive: (): Promise<TasksActiveView> => request("/api/tasks/active"),
  cancelTask: (id: string): Promise<TaskView> =>
    request("/api/tasks/" + encodeURIComponent(id) + "/cancel", { method: "POST" }),
  retryTask: (
    id: string,
    input: string,
    clientTurnId: string,
  ): Promise<StartTurnResult> =>
    request("/api/tasks/" + encodeURIComponent(id) + "/retry", {
      method: "POST",
      body: JSON.stringify({ input, clientTurnId }),
    }),
  testModel: (input: {
    name?: string;
    provider?: ModelProvider;
    model?: string;
    baseUrl?: string;
    apiKey?: string;
  }): Promise<{
    ok: boolean;
    latencyMs: number;
    error?: { code: string; message: string };
  }> =>
    request("/api/settings/models/test", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  testModelVideo: (input: {
    name?: string;
    provider?: ModelProvider;
    model?: string;
    baseUrl?: string;
    apiKey?: string;
    supportsVideo?: boolean;
    videoTransport?: "auto" | "openai-video-url" | "gemini-files" | "none";
    videoMaxBytes?: number;
  }): Promise<{
    ok: boolean;
    latencyMs: number;
    error?: { code: string; message: string };
  }> =>
    request("/api/settings/models/test-video", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  downloadBackup: async (): Promise<Blob> => {
    const response = await rawFetch("/api/backup", { credentials: "same-origin" });
    if (!response.ok) throw await responseError(response);
    return await response.blob();
  },
  restoreBackup: (bundle: unknown): Promise<{ ok: boolean; restartRequired: boolean }> =>
    request("/api/backup/restore", {
      method: "POST",
      body: JSON.stringify(bundle),
    }),
  botSettings: (botId: string): Promise<BotSettingsView> =>
    request<BotSettingsView>(botPath(botId) + "/settings"),
  /** M4：远端部署状态与触发下发 */
  botDeployment: (botId: string): Promise<{ botId: string; deployment: { ownerNodeId?: string; connectionId?: string; workspace?: string }; nodeOnline: boolean }> =>
    request(botPath(botId) + "/deployment"),
  deployBot: (botId: string, input: { connectionId: string; instanceId?: string }): Promise<{ ok: boolean; started: boolean; error?: string }> =>
    request(botPath(botId) + "/deploy", { method: "POST", body: JSON.stringify(input) }),
  /** 绑定已有远端 Bot 实例（只登记归属与远端目录，不下发启动代码） */
  bindBotDeployment: (botId: string, input: { instanceId: string; workspace: string }): Promise<{ ok: boolean; deployment: { ownerNodeId?: string; connectionId?: string; workspace?: string } }> =>
    request(botPath(botId) + "/deployment", { method: "POST", body: JSON.stringify(input) }),
  /** 撤回远端部署，回到本机执行 */
  undeployBot: (botId: string): Promise<{ ok: boolean; deployment: { ownerNodeId?: string; connectionId?: string; workspace?: string } }> =>
    request(botPath(botId) + "/undeploy", { method: "POST" }),
  /** 检查点：会话级工作区快照与恢复 */
  listCheckpoints: (botId: string): Promise<CheckpointListView> =>
    request<CheckpointListView>(botPath(botId) + "/checkpoints"),
  createCheckpoint: (
    botId: string,
    input: { turnIndex: number; source?: "manual" | "turn" },
  ): Promise<CheckpointView> =>
    request<CheckpointView>(botPath(botId) + "/checkpoints", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  restoreCheckpoint: (botId: string, id: string): Promise<CheckpointRestoreView> =>
    request<CheckpointRestoreView>(botPath(botId) + "/checkpoints/" + encodeURIComponent(id) + "/restore", {
      method: "POST",
    }),
  updateBotSettings: (
    botId: string,
    input: {
      name?: string;
      avatar?: BotAvatarStyle | null;
      group?: string;
      purpose?: string;
      specialties?: string[];
      workspace?: string;
      workspaceEnv?: "windows" | "wsl" | "remote";
      workspaceConnectionId?: string | null;
      model?: string;
      soul?: string;
      maxSteps?: number;
      maxToolCalls?: number;
      enabledTools?: string[];
      enabledSkills?: string[];
      enabledSkillsWsl?: string[];
      enabledSkillsRemote?: string[];
      skillDirs?: string[];
      skillDirsWsl?: string[];
      skillDirsRemote?: string[];
      enabledConnectors?: string[];
      enabledMcpServers?: string[];
      enabledMcpTools?: string[];
      contextChars?: number;
      reasoningEffort?: ReasoningEffortSetting;
      codeAgent?: CodeAgentSettings | null;
      codeAgentCapabilities?: BotSettingsView["codeAgentCapabilities"];
      codeAgentCapabilitiesWsl?: BotSettingsView["codeAgentCapabilitiesWsl"];
      codeAgentCapabilitiesRemote?: BotSettingsView["codeAgentCapabilitiesRemote"];
      autoOpenRemoteDesktop?: boolean;
      learnFromDelegation?: boolean;
      ui?: BotUiDescriptor | null;
    },
  ): Promise<BotSettingsView> =>
    request<BotSettingsView>(botPath(botId) + "/settings", {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  learning: (botId: string): Promise<LearningView> =>
    request<LearningView>(botPath(botId) + "/learning"),
  backgroundTasks: (botId: string): Promise<BackgroundTasksView> =>
    request<BackgroundTasksView>(botPath(botId) + "/background"),
  cancelBackgroundJob: (
    botId: string,
    jobId: string,
  ): Promise<{ result: { stopped: boolean; status?: string; exitCode?: number } }> =>
    request<{ result: { stopped: boolean; status?: string; exitCode?: number } }>(
      botPath(botId) + "/background/jobs/" + encodeURIComponent(jobId) + "/cancel",
      { method: "POST" },
    ),
  cancelBackgroundWorker: (
    botId: string,
    workerId: string,
  ): Promise<{ result: { cancelled: boolean } }> =>
    request<{ result: { cancelled: boolean } }>(
      botPath(botId) + "/background/workers/" + encodeURIComponent(workerId) + "/cancel",
      { method: "POST" },
    ),
  learningTrace: (
    botId: string,
    turnId: string,
  ): Promise<{ trace: LearningTraceDetailView | null }> =>
    request<{ trace: LearningTraceDetailView | null }>(
      botPath(botId) + "/learning/traces/" + encodeURIComponent(turnId),
    ),
  retryLearningDeadLetter: (
    botId: string,
    id: string,
  ): Promise<{ result: { retried: number } }> =>
    request<{ result: { retried: number } }>(
      botPath(botId) + "/learning/dead-letters/" + encodeURIComponent(id) + "/retry",
      { method: "POST" },
    ),
  deleteLearningDeadLetter: (botId: string, id: string): Promise<void> =>
    request<void>(botPath(botId) + "/learning/dead-letters/" + encodeURIComponent(id), {
      method: "DELETE",
    }),
  retireLearningRule: (
    botId: string,
    id: string,
  ): Promise<{ result: { retired: boolean } }> =>
    request<{ result: { retired: boolean } }>(
      botPath(botId) + "/learning/rules/" + encodeURIComponent(id) + "/retire",
      { method: "POST" },
    ),
  retireLearningPreference: (
    botId: string,
    id: string,
  ): Promise<{ result: { retired: boolean } }> =>
    request<{ result: { retired: boolean } }>(
      botPath(botId) + "/learning/preferences/" + encodeURIComponent(id) + "/retire",
      { method: "POST" },
    ),
  dismissLearningCapabilityGap: (
    botId: string,
    id: string,
  ): Promise<{ result: { dismissed: boolean } }> =>
    request<{ result: { dismissed: boolean } }>(
      botPath(botId) + "/learning/capability-gaps/" + encodeURIComponent(id) + "/dismiss",
      { method: "POST" },
    ),
  updateLearningSkillDraft: (
    botId: string,
    id: string,
    input: { name?: string; description?: string; triggers?: string[]; body?: string },
  ): Promise<{ result: LearningSkillDraftView }> =>
    request<{ result: LearningSkillDraftView }>(
      botPath(botId) + "/learning/skill-drafts/" + encodeURIComponent(id),
      { method: "PATCH", body: JSON.stringify(input), headers: { "content-type": "application/json" } },
    ),
  approveLearningSkillDraft: (
    botId: string,
    id: string,
    input: { name?: string; description?: string; triggers?: string[]; body?: string },
  ): Promise<{ result: { draft: LearningSkillDraftView; skill: string } }> =>
    request<{ result: { draft: LearningSkillDraftView; skill: string } }>(
      botPath(botId) + "/learning/skill-drafts/" + encodeURIComponent(id) + "/approve",
      { method: "POST", body: JSON.stringify(input), headers: { "content-type": "application/json" } },
    ),
  dismissLearningSkillDraft: (
    botId: string,
    id: string,
  ): Promise<{ result: LearningSkillDraftView }> =>
    request<{ result: LearningSkillDraftView }>(
      botPath(botId) + "/learning/skill-drafts/" + encodeURIComponent(id) + "/dismiss",
      { method: "POST" },
    ),
  updateLearningConfig: (
    botId: string,
    input: Partial<LearningConfigView>,
  ): Promise<LearningConfigView> =>
    request<LearningConfigView>(botPath(botId) + "/learning/config", {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  rollbackLearningSoul: (
    botId: string,
  ): Promise<{ result: { restored: string; retired: number } | null }> =>
    request<{ result: { restored: string; retired: number } | null }>(
      botPath(botId) + "/learning/soul-rollback",
      { method: "POST" },
    ),
  codeAgents: (): Promise<CodeAgentProvidersView> =>
    request<CodeAgentProvidersView>("/api/code-agents"),
  /** 远端 SSH 连接管理 */
  remoteConnections: (): Promise<{ connections: RemoteConnectionView[] }> =>
    request<{ connections: RemoteConnectionView[] }>("/api/remote-connections"),
  /** 新增远端 Bot 实例：选 SSH 主机下发 worker 并注册（owner/admin） */
  deployNode: (input: { connectionId: string; instanceId: string; port?: number; templateId?: string; modelName?: string }): Promise<{
    ok: boolean;
    instanceId: string;
    remoteHome: string;
    remoteHost: string;
    endpoint: string;
    started: boolean;
    error?: string;
  }> => request("/api/nodes/deploy", { method: "POST", body: JSON.stringify(input) }),
  /** 已接入远端 Bot 实例（owner/admin）；endpoint 为 服务器IP:端口 形式的访问地址 */
  nodes: (): Promise<{
    nodes: Array<{ instanceId: string; online: boolean; capabilities: { version: number; capabilities: string[] }; lastSeen: number }>;
    instances: Array<{
      instanceId: string; online: boolean; endpoint?: string; port?: number; remoteHost?: string;
      deployTemplateId?: string; deployTemplateName?: string; connectionId?: string; modelName?: string;
    }>;
  }> => request("/api/nodes"),
  /** 为远端 Bot 实例签发接入凭证（owner/admin；明文仅返回一次） */
  issueNodeToken: (instanceId: string): Promise<{ instanceId: string; token: string }> =>
    request("/api/nodes/" + encodeURIComponent(instanceId) + "/token", { method: "POST" }),
  /** 撤销远端 Bot 实例的接入凭证（owner/admin） */
  revokeNodeToken: (instanceId: string): Promise<{ ok: boolean }> =>
    request("/api/nodes/" + encodeURIComponent(instanceId) + "/token", { method: "DELETE" }),

  /** Bot 模板（按 ownerUserId 隔离） */
  botTemplates: (): Promise<{ templates: BotTemplate[] }> => request("/api/bot-templates"),
  saveBotTemplate: (botId: string, input: { name: string; description?: string }): Promise<{ template: BotTemplate }> =>
    request("/api/bots/" + encodeURIComponent(botId) + "/save-template", { method: "POST", body: JSON.stringify(input) }),
  renameBotTemplate: (id: string, input: { name: string; description?: string }): Promise<{ template: BotTemplate }> =>
    request("/api/bot-templates/" + encodeURIComponent(id), { method: "PATCH", body: JSON.stringify(input) }),
  deleteBotTemplate: (id: string): Promise<{ ok: boolean }> =>
    request("/api/bot-templates/" + encodeURIComponent(id), { method: "DELETE" }),
  /** 远端部署模板（owner/admin） */
  remoteBotTemplates: (): Promise<{ templates: RemoteBotTemplate[] }> => request("/api/remote-bot-templates"),
  saveRemoteBotTemplate: (input: { id?: string; name: string; description?: string; capabilities: RemoteBotCapability[] }): Promise<{ template: RemoteBotTemplate }> =>
    request("/api/remote-bot-templates", { method: "PUT", body: JSON.stringify(input) }),
  deleteRemoteBotTemplate: (id: string): Promise<{ ok: boolean }> =>
    request("/api/remote-bot-templates/" + encodeURIComponent(id), { method: "DELETE" }),
  /** 模板包导入导出 */
  exportBotTemplate: async (id: string, opts: { resources?: boolean; secrets?: boolean } = {}): Promise<Blob> => {
    const query = new URLSearchParams();
    if (opts.resources === false) query.set("resources", "0");
    if (opts.secrets) query.set("secrets", "1");
    const response = await rawFetch("/api/bot-templates/" + encodeURIComponent(id) + "/export" + (query.toString() ? "?" + query : ""), { credentials: "same-origin" });
    if (!response.ok) throw await responseError(response);
    return await response.blob();
  },
  exportRemoteBotTemplate: async (id: string, opts: { secrets?: boolean } = {}): Promise<Blob> => {
    const query = new URLSearchParams();
    if (opts.secrets) query.set("secrets", "1");
    const response = await rawFetch("/api/remote-bot-templates/" + encodeURIComponent(id) + "/export" + (query.toString() ? "?" + query : ""), { credentials: "same-origin" });
    if (!response.ok) throw await responseError(response);
    return await response.blob();
  },
  previewTemplateImport: (bytes: ArrayBuffer): Promise<TemplateImportPreview> =>
    request("/api/templates/import/preview", { method: "POST", headers: { "content-type": "application/zip" }, body: bytes }),
  importTemplate: (bytes: ArrayBuffer, conflict: "skip" | "overwrite"): Promise<TemplateImportResult> =>
    request("/api/templates/import?conflict=" + conflict, { method: "POST", headers: { "content-type": "application/zip" }, body: bytes }),
  saveRemoteConnection: (connection: RemoteConnection): Promise<RemoteConnection> =>
    request<RemoteConnection>("/api/remote-connections", {
      method: "PUT",
      body: JSON.stringify(connection),
    }),
  deleteRemoteConnection: (id: string): Promise<{ ok: boolean }> =>
    request<{ ok: boolean }>("/api/remote-connections/" + encodeURIComponent(id), {
      method: "DELETE",
    }),
  testRemoteConnection: (connection: RemoteConnection): Promise<RemoteConnectionTestResult> =>
    request<RemoteConnectionTestResult>(
      "/api/remote-connections/" +
        encodeURIComponent(connection.id || "new") +
        "?action=test",
      { method: "POST", body: JSON.stringify(connection) },
    ),
  warmWsl: (): Promise<{ ok: boolean }> =>
    request<{ ok: boolean }>("/api/wsl/warm", { method: "POST" }),
  refreshBotSkills: (
    botId: string,
    env: "windows" | "wsl" | "remote" = "windows",
  ): Promise<BotSettingsView> =>
    request<BotSettingsView>(botPath(botId) + `/skills/refresh?env=${env}`, {
      method: "POST",
    }),
  refreshCodeAgent: (
    provider: string,
    environment: "windows" | "wsl" | "remote" = "windows",
    connectionId?: string,
  ): Promise<CodeAgentProviderView> =>
    request<CodeAgentProviderView>(
      `/api/code-agents/${encodeURIComponent(provider)}/refresh?env=${environment}` +
        (connectionId ? "&connectionId=" + encodeURIComponent(connectionId) : ""),
      { method: "POST" },
    ),
  installCodeAgent: (
    provider: string,
    environment: "windows" | "wsl" | "remote" = "windows",
    connectionId?: string,
  ): Promise<{ ok: boolean; version?: string; message?: string }> =>
    request<{ ok: boolean; version?: string; message?: string }>(
      `/api/code-agents/${encodeURIComponent(provider)}/install?env=${environment}` +
        (connectionId ? "&connectionId=" + encodeURIComponent(connectionId) : ""),
      { method: "POST" },
    ),
  updateCodeAgent: (
    provider: string,
    environment: "windows" | "wsl" | "remote" = "windows",
    connectionId?: string,
  ): Promise<{ view: CodeAgentProviderView; updated: boolean; message: string }> =>
    request<{ view: CodeAgentProviderView; updated: boolean; message: string }>(
      `/api/code-agents/${encodeURIComponent(provider)}/update?env=${environment}` +
        (connectionId ? "&connectionId=" + encodeURIComponent(connectionId) : ""),
      { method: "POST" },
    ),
  codeAgentConfig: (provider: string): Promise<CodeAgentConfigView> =>
    request<CodeAgentConfigView>(`/api/code-agents/${encodeURIComponent(provider)}/config`),
  updateCodeAgentConfig: (
    provider: string,
    input: Omit<Partial<CodeAgentConfigView>, "tools" | "mcpServers" | "skills"> & {
      apiKey?: string;
      /** null 表示清除该项，回到执行手默认 */
      tools?: string[] | null;
      mcpServers?: string[] | null;
      skills?: string[] | null;
    },
  ): Promise<CodeAgentConfigView> =>
    request<CodeAgentConfigView>(
      `/api/code-agents/${encodeURIComponent(provider)}/config`,
      { method: "PATCH", body: JSON.stringify(input) },
    ),
  resetCodeAgentConfig: (provider: string): Promise<CodeAgentConfigView> =>
    request<CodeAgentConfigView>(`/api/code-agents/${encodeURIComponent(provider)}/config`, {
      method: "DELETE",
    }),
  codeAgentRuns: (
    botId: string,
    provider?: string,
  ): Promise<Array<{ taskId: string; updatedAt: number; bytes: number; provider?: string }>> => {
    const query = provider ? `?provider=${encodeURIComponent(provider)}` : "";
    return request<Array<{ taskId: string; updatedAt: number; bytes: number; provider?: string }>>(
      `/api/code-agents/runs/${encodeURIComponent(botId)}${query}`,
    );
  },
  codeAgentRunLog: async (botId: string, taskId: string): Promise<string> => {
    const response = await rawFetch(
      `/api/code-agents/runs/${encodeURIComponent(botId)}/${encodeURIComponent(taskId)}`,
      { credentials: "same-origin" },
    );
    if (!response.ok) throw await responseError(response);
    return await response.text();
  },
  attachCodeAgent: (botId: string): Promise<{ id: string; sessionId: string; provider: string }> =>
    request<{ id: string; sessionId: string; provider: string }>(
      `/api/code-agents/attach/${encodeURIComponent(botId)}`,
      { method: "POST" },
    ),
  sendToCodeAgent: (
    botId: string,
    text: string,
  ): Promise<{ stopReason: string; text: string }> =>
    request<{ stopReason: string; text: string }>(
      `/api/code-agents/attach/${encodeURIComponent(botId)}/send`,
      { method: "POST", body: JSON.stringify({ text }) },
    ),
  cancelCodeAgent: (botId: string): Promise<{ ok: boolean }> =>
    request<{ ok: boolean }>(`/api/code-agents/attach/${encodeURIComponent(botId)}/cancel`, {
      method: "POST",
    }),
  detachCodeAgent: (botId: string): Promise<{ sessionId: string; summary: string }> =>
    request<{ sessionId: string; summary: string }>(
      `/api/code-agents/attach/${encodeURIComponent(botId)}`,
      { method: "DELETE" },
    ),
  botMemoryContent: (botId: string): Promise<{ content: string }> =>
    request<{ content: string }>(botPath(botId) + "/memory/content"),
  saveBotMemoryContent: (
    botId: string,
    content: string,
  ): Promise<{ content: string; warning?: string }> =>
    request<{ content: string; warning?: string }>(botPath(botId) + "/memory/content", {
      method: "PUT",
      body: JSON.stringify({ content }),
    }),
  botMemoryCommits: (botId: string): Promise<{ commits: MemoryCommit[] }> =>
    request<{ commits: MemoryCommit[] }>(botPath(botId) + "/memory"),
  botMemoryDiff: (botId: string, hash: string): Promise<{ hash: string; diff: string }> =>
    request<{ hash: string; diff: string }>(
      botPath(botId) + "/memory/commits/" + encodeURIComponent(hash),
    ),
  botMemoryFacts: (botId: string): Promise<MemoryFactsView> =>
    request<MemoryFactsView>(botPath(botId) + "/memory/facts"),
  updateBotFact: (botId: string, factId: string, body: string): Promise<MemoryFactsView> =>
    request<MemoryFactsView>(botPath(botId) + "/memory/facts/" + encodeURIComponent(factId), {
      method: "PATCH",
      body: JSON.stringify({ body }),
    }),
  forgetBotFact: (botId: string, factId: string): Promise<MemoryFactsView> =>
    request<MemoryFactsView>(botPath(botId) + "/memory/facts/" + encodeURIComponent(factId), {
      method: "DELETE",
    }),
  botMemoryEpisodes: (botId: string, limit = 50, includeArchived = false): Promise<MemoryEpisodesView> =>
    request<MemoryEpisodesView>(
      botPath(botId) + "/memory/episodes?limit=" + limit + (includeArchived ? "&includeArchived=1" : ""),
    ),
  memoryTimeline: (
    botId: string,
    params: { kind?: string; categoryId?: string; q?: string; limit?: number; cursor?: string } = {},
  ): Promise<MemoryTimelineView> => {
    const query = new URLSearchParams();
    if (params.kind && params.kind !== "all") query.set("kind", params.kind);
    if (params.categoryId) query.set("categoryId", params.categoryId);
    if (params.q) query.set("q", params.q);
    if (params.limit) query.set("limit", String(params.limit));
    if (params.cursor) query.set("cursor", params.cursor);
    return request<MemoryTimelineView>(botPath(botId) + "/memory/timeline?" + query.toString());
  },
  memoryCategories: (botId: string): Promise<{ categories: MemoryCategoryView[] }> =>
    request<{ categories: MemoryCategoryView[] }>(botPath(botId) + "/memory/categories"),
  saveMemoryCategories: (
    botId: string,
    categories: MemoryCategoryView[],
  ): Promise<{ categories: MemoryCategoryView[] }> =>
    request<{ categories: MemoryCategoryView[] }>(botPath(botId) + "/memory/categories", {
      method: "PUT",
      body: JSON.stringify({ categories }),
    }),
  deleteMemoryCategory: (
    botId: string,
    categoryId: string,
    moveTo?: string,
  ): Promise<{ categories: MemoryCategoryView[]; moved: number }> =>
    request<{ categories: MemoryCategoryView[]; moved: number }>(
      botPath(botId) + "/memory/categories/" + encodeURIComponent(categoryId) +
        (moveTo ? "?moveTo=" + encodeURIComponent(moveTo) : ""),
      { method: "DELETE" },
    ),
  createBotFact: (
    botId: string,
    input: { body: string; categoryId?: string; volatility?: string },
  ): Promise<MemoryFactsView & { fact: import("@hl/contracts").FactView }> =>
    request<MemoryFactsView & { fact: import("@hl/contracts").FactView }>(
      botPath(botId) + "/memory/facts",
      { method: "POST", body: JSON.stringify(input) },
    ),
  updateBotFactFields: (
    botId: string,
    factId: string,
    patch: { body?: string; categoryId?: string; locked?: boolean; volatility?: string },
  ): Promise<MemoryFactsView & { fact: import("@hl/contracts").FactView }> =>
    request<MemoryFactsView & { fact: import("@hl/contracts").FactView }>(
      botPath(botId) + "/memory/facts/" + encodeURIComponent(factId),
      { method: "PATCH", body: JSON.stringify(patch) },
    ),
  restoreBotFact: (botId: string, factId: string): Promise<MemoryFactsView> =>
    request<MemoryFactsView>(botPath(botId) + "/memory/facts/" + encodeURIComponent(factId) + "/restore", {
      method: "POST",
    }),
  updateBotEpisode: (
    botId: string,
    episodeId: string,
    patch: Record<string, unknown>,
  ): Promise<import("@hl/contracts").EpisodeView> =>
    request<import("@hl/contracts").EpisodeView>(
      botPath(botId) + "/memory/episodes/" + encodeURIComponent(episodeId),
      { method: "PATCH", body: JSON.stringify(patch) },
    ),
  archiveBotEpisode: (botId: string, episodeId: string): Promise<import("@hl/contracts").EpisodeView> =>
    request<import("@hl/contracts").EpisodeView>(
      botPath(botId) + "/memory/episodes/" + encodeURIComponent(episodeId),
      { method: "DELETE" },
    ),
  restoreBotEpisode: (botId: string, episodeId: string): Promise<import("@hl/contracts").EpisodeView> =>
    request<import("@hl/contracts").EpisodeView>(
      botPath(botId) + "/memory/episodes/" + encodeURIComponent(episodeId) + "/restore",
      { method: "POST" },
    ),
  memoryBatch: (
    botId: string,
    input: { action: MemoryBatchAction; ids: string[]; categoryId?: string },
  ): Promise<{ updated: number; skipped: string[] }> =>
    request<{ updated: number; skipped: string[] }>(botPath(botId) + "/memory/batch", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  memoryHistory: (
    botId: string,
    params: { limit?: number; cursor?: string; entityId?: string } = {},
  ): Promise<MemoryHistoryView> => {
    const query = new URLSearchParams();
    if (params.limit) query.set("limit", String(params.limit));
    if (params.cursor) query.set("cursor", params.cursor);
    if (params.entityId) query.set("entityId", params.entityId);
    return request<MemoryHistoryView>(botPath(botId) + "/memory/history?" + query.toString());
  },
  undoMemoryHistory: (
    botId: string,
    rowId: string,
  ): Promise<{ undone: number; skipped: string[]; row: import("@hl/contracts").MemoryHistoryRowView }> =>
    request<{ undone: number; skipped: string[]; row: import("@hl/contracts").MemoryHistoryRowView }>(
      botPath(botId) + "/memory/history/" + encodeURIComponent(rowId) + "/undo",
      { method: "POST" },
    ),
  memoryTidy: (botId: string): Promise<MemoryTidyView> =>
    request<MemoryTidyView>(botPath(botId) + "/memory/tidy"),
  updateMemoryTidyConfig: (
    botId: string,
    patch: Partial<MemoryTidyConfigView>,
  ): Promise<MemoryTidyView> =>
    request<MemoryTidyView>(botPath(botId) + "/memory/tidy/config", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  runMemoryTidy: (
    botId: string,
    includeLegacy = false,
  ): Promise<{ ran: boolean; reason?: string; error?: string; view: MemoryTidyView }> =>
    request<{ ran: boolean; reason?: string; error?: string; view: MemoryTidyView }>(
      botPath(botId) + "/memory/tidy/run",
      { method: "POST", body: JSON.stringify({ includeLegacy }) },
    ),
  knowledge: (botId: string): Promise<KnowledgeView> =>
    request<KnowledgeView>(botPath(botId) + "/knowledge"),
  knowledgeDoc: (botId: string, id: string): Promise<KnowledgeDocView> =>
    request<KnowledgeDocView>(
      botPath(botId) + "/knowledge/docs/" + encodeURIComponent(id),
    ),
  knowledgeCreate: (
    botId: string,
    input: {
      id?: string;
      title: string;
      type: string;
      tags?: string[];
      body: string;
      status?: string;
      confidence?: string;
      lockedByUser?: boolean;
    },
  ): Promise<KnowledgeDocView> =>
    request<KnowledgeDocView>(botPath(botId) + "/knowledge/docs", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  knowledgeUpdate: (
    botId: string,
    id: string,
    input: {
      title?: string;
      type?: string;
      tags?: string[];
      body?: string;
      status?: string;
      confidence?: string;
      lockedByUser?: boolean;
    },
  ): Promise<KnowledgeDocView> =>
    request<KnowledgeDocView>(
      botPath(botId) + "/knowledge/docs/" + encodeURIComponent(id),
      { method: "PATCH", body: JSON.stringify(input) },
    ),
  knowledgeArchive: (botId: string, id: string): Promise<{ archived: boolean }> =>
    request<{ archived: boolean }>(
      botPath(botId) + "/knowledge/docs/" + encodeURIComponent(id),
      { method: "DELETE" },
    ),
  knowledgeRestore: (botId: string, id: string): Promise<{ restored: boolean }> =>
    request<{ restored: boolean }>(
      botPath(botId) + "/knowledge/docs/" + encodeURIComponent(id) + "/restore",
      { method: "POST" },
    ),
  knowledgeDelete: (botId: string, id: string): Promise<{ deleted: boolean }> =>
    request<{ deleted: boolean }>(
      botPath(botId) + "/knowledge/docs/" + encodeURIComponent(id) + "?hard=1",
      { method: "DELETE" },
    ),
  knowledgeRenameDoc: (botId: string, id: string, title: string): Promise<{ doc: KnowledgeDocView }> =>
    request<{ doc: KnowledgeDocView }>(
      botPath(botId) + "/knowledge/docs/" + encodeURIComponent(id) + "/rename",
      { method: "PATCH", body: JSON.stringify({ title }) },
    ),
  knowledgeMoveDoc: (
    botId: string,
    id: string,
    folder: string,
  ): Promise<{ doc: KnowledgeDocView }> =>
    request<{ doc: KnowledgeDocView }>(
      botPath(botId) + "/knowledge/docs/" + encodeURIComponent(id) + "/folder",
      { method: "PATCH", body: JSON.stringify({ folder }) },
    ),
  knowledgeFolders: {
    create: (botId: string, id: string): Promise<{ folder: KnowledgeFolderView }> =>
      request<{ folder: KnowledgeFolderView }>(botPath(botId) + "/knowledge/folders", {
        method: "POST",
        body: JSON.stringify({ id }),
      }),
    delete: (botId: string, id: string): Promise<{ deleted: boolean }> =>
      request<{ deleted: boolean }>(
        botPath(botId) + "/knowledge/folders/" + encodeURIComponent(id),
        { method: "DELETE" },
      ),
    move: (
      botId: string,
      id: string,
      parent: string,
      name?: string,
    ): Promise<{ folder: KnowledgeFolderView }> =>
      request<{ folder: KnowledgeFolderView }>(
        botPath(botId) + "/knowledge/folders/" + encodeURIComponent(id),
        { method: "PATCH", body: JSON.stringify({ parent, name }) },
      ),
  },
  knowledgeMaintenance: (
    botId: string,
  ): Promise<{ suggestions: KnowledgeSuggestionView[] }> =>
    request<{ suggestions: KnowledgeSuggestionView[] }>(
      botPath(botId) + "/knowledge/maintenance",
    ),
  knowledgeApplySuggestion: (
    botId: string,
    suggestionId: string,
    action: "merge" | "archive" | "delete",
  ): Promise<{ result: { docId?: string; affected: number } }> =>
    request<{ result: { docId?: string; affected: number } }>(
      botPath(botId) +
        "/knowledge/maintenance/" +
        encodeURIComponent(suggestionId) +
        "/apply",
      { method: "POST", body: JSON.stringify({ action }) },
    ),
  knowledgeSearch: (
    botId: string,
    query: string,
    options: { type?: string; tags?: string[]; limit?: number } = {},
  ): Promise<{ results: KnowledgeSearchResultView[] }> =>
    request<{ results: KnowledgeSearchResultView[] }>(botPath(botId) + "/knowledge/search", {
      method: "POST",
      body: JSON.stringify({ query, ...options }),
    }),
  knowledgeCommits: (
    botId: string,
    id?: string,
  ): Promise<{ commits: KnowledgeCommitView[] }> =>
    request<{ commits: KnowledgeCommitView[] }>(
      botPath(botId) +
        "/knowledge/commits" +
        (id ? "/" + encodeURIComponent(id) : ""),
    ),
  knowledgeDiff: (botId: string, hash: string): Promise<{ hash: string; diff: string }> =>
    request<{ hash: string; diff: string }>(
      botPath(botId) + "/knowledge/diff/" + encodeURIComponent(hash),
    ),
  knowledgeExportUrl: (
    botId: string,
    options: { format: "md" | "zip" | "json"; doc?: string; scope?: "bot" | "all" } = {
      format: "md",
    },
  ): string => {
    const params = new URLSearchParams({ format: options.format });
    if (options.doc) params.set("doc", options.doc);
    if (options.scope) params.set("scope", options.scope);
    return botPath(botId) + "/knowledge/export?" + params.toString();
  },
  vaultList: (): Promise<{ items: VaultItemView[] }> => request<{ items: VaultItemView[] }>("/api/vault"),
  vaultGet: (id: string): Promise<VaultItemView> =>
    request<VaultItemView>("/api/vault/" + encodeURIComponent(id)),
  vaultCreate: (input: {
    kind: VaultKind;
    title: string;
    fields: Array<{ key: string; label?: string; value: string; secret?: boolean }>;
    tags?: string[];
    allowedHosts?: string[];
  }): Promise<VaultItemView> =>
    request<VaultItemView>("/api/vault", { method: "POST", body: JSON.stringify(input) }),
  vaultUpdate: (
    id: string,
    input: {
      title?: string;
      fields?: Array<{ key: string; label?: string; value?: string; secret?: boolean }>;
      removeFields?: string[];
      tags?: string[];
      allowedHosts?: string[];
    },
  ): Promise<VaultItemView> =>
    request<VaultItemView>("/api/vault/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  vaultReveal: (
    id: string,
    keys?: string[],
  ): Promise<{ values: Record<string, string> }> =>
    request<{ values: Record<string, string> }>(
      "/api/vault/" + encodeURIComponent(id) + "/reveal",
      { method: "POST", body: JSON.stringify(keys ? { keys } : {}) },
    ),
  vaultRemove: (id: string): Promise<{ removed: boolean }> =>
    request<{ removed: boolean }>("/api/vault/" + encodeURIComponent(id), { method: "DELETE" }),
  vaultProposals: (): Promise<{ proposals: VaultProposalView[] }> =>
    request<{ proposals: VaultProposalView[] }>("/api/vault/proposals"),
  vaultAcceptProposal: (id: string): Promise<{ item: VaultItemView }> =>
    request<{ item: VaultItemView }>(
      "/api/vault/proposals/" + encodeURIComponent(id) + "/accept",
      { method: "POST" },
    ),
  vaultRejectProposal: (id: string): Promise<{ rejected: boolean }> =>
    request<{ rejected: boolean }>(
      "/api/vault/proposals/" + encodeURIComponent(id) + "/reject",
      { method: "POST" },
    ),
  inbox: (): Promise<InboxView> => request<InboxView>("/api/inbox"),
  today: (): Promise<TodayView> => request<TodayView>("/api/today"),
  actionGateStatus: (): Promise<{ mode: ActionGateMode; pendingCount: number }> =>
    request<{ mode: ActionGateMode; pendingCount: number }>("/api/action-gate"),
  setActionGateMode: (mode: ActionGateMode): Promise<{ mode: ActionGateMode; pendingCount: number }> =>
    request<{ mode: ActionGateMode; pendingCount: number }>("/api/action-gate", {
      method: "PATCH",
      body: JSON.stringify({ mode }),
    }),
  profile: (): Promise<ProfileView> => request<ProfileView>("/api/profile"),
  saveProfileSection: (input: {
    id?: string;
    title: string;
    category?: string;
    sensitivity?: "basic" | "sensitive";
    content: string;
  }): Promise<{ section: ProfileSectionView }> =>
    request<{ section: ProfileSectionView }>("/api/profile/sections", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  deleteProfileSection: (id: string): Promise<{ removed: boolean }> =>
    request<{ removed: boolean }>("/api/profile/sections/" + encodeURIComponent(id), { method: "DELETE" }),
  decideProfileProposal: (id: string, accept: boolean): Promise<{ proposal: ProfileProposalView }> =>
    request<{ proposal: ProfileProposalView }>(
      "/api/profile/proposals/" + encodeURIComponent(id) + "/decide",
      { method: "POST", body: JSON.stringify({ accept }) },
    ),
  digestSettings: (): Promise<DigestSettingsView> => request<DigestSettingsView>("/api/digest-settings"),
  updateDigestSettings: (patch: Partial<DigestSettingsView>): Promise<DigestSettingsView> =>
    request<DigestSettingsView>("/api/digest-settings", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  botProposals: (): Promise<{ proposals: BotProposalView[] }> =>
    request<{ proposals: BotProposalView[] }>("/api/bot-proposals"),
  acceptBotProposal: (id: string): Promise<{ proposal: BotProposalView; bot: BotSummary }> =>
    request<{ proposal: BotProposalView; bot: BotSummary }>(
      "/api/bot-proposals/" + encodeURIComponent(id) + "/accept",
      { method: "POST" },
    ),
  declineBotProposal: (id: string): Promise<{ proposal: BotProposalView }> =>
    request<{ proposal: BotProposalView }>(
      "/api/bot-proposals/" + encodeURIComponent(id) + "/decline",
      { method: "POST" },
    ),
  actionRequests: (): Promise<{ requests: ActionRequestView[] }> =>
    request<{ requests: ActionRequestView[] }>("/api/action-requests"),
  decideActionRequest: (id: string, approved: boolean): Promise<{ request: ActionRequestView }> =>
    request<{ request: ActionRequestView }>("/api/action-requests/" + encodeURIComponent(id) + "/decide", {
      method: "POST",
      body: JSON.stringify({ approved }),
    }),
  matters: (filter: {
    botId?: string;
    status?: string;
    includeClosed?: boolean;
    includeBackground?: boolean;
    limit?: number;
    cursor?: string;
  } = {}): Promise<MatterListView> => {
    const params = new URLSearchParams();
    if (filter.botId) params.set("botId", filter.botId);
    if (filter.status) params.set("status", filter.status);
    if (filter.includeClosed) params.set("includeClosed", "1");
    if (filter.includeBackground) params.set("includeBackground", "1");
    if (filter.limit) params.set("limit", String(filter.limit));
    if (filter.cursor) params.set("cursor", filter.cursor);
    const query = params.toString();
    return request<MatterListView>("/api/matters" + (query ? "?" + query : ""));
  },
  matter: (id: string): Promise<MatterDetailView> =>
    request<MatterDetailView>("/api/matters/" + encodeURIComponent(id)),
  createMatter: (input: MatterCreateInput & { botId?: string }): Promise<{ matter: Matter }> =>
    request<{ matter: Matter }>("/api/matters", { method: "POST", body: JSON.stringify(input) }),
  updateMatter: (id: string, patch: MatterPatchInput): Promise<{ matter: Matter }> =>
    request<{ matter: Matter }>("/api/matters/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  answerMatter: (id: string, input: MatterAnswerInput): Promise<MatterAnswerResult> =>
    request<MatterAnswerResult>("/api/matters/" + encodeURIComponent(id) + "/answer", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  commentMatter: (id: string, text: string): Promise<{ matter: Matter }> =>
    request<{ matter: Matter }>("/api/matters/" + encodeURIComponent(id) + "/comment", {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  wakeMatter: (id: string, note?: string): Promise<{ matter: Matter; wakeTurnId?: string; wakeSkipped?: string }> =>
    request<{ matter: Matter; wakeTurnId?: string; wakeSkipped?: string }>(
      "/api/matters/" + encodeURIComponent(id) + "/wake",
      { method: "POST", body: JSON.stringify(note ? { note } : {}) },
    ),
  updateCheck: (): Promise<UpdateStatusView> =>
    request<UpdateStatusView>("/api/update/check", { method: "POST" }),
  updateDownload: (): Promise<{ started: boolean; message?: string }> =>
    request<{ started: boolean; message?: string }>("/api/update/download", { method: "POST" }),
  home: (): Promise<HomeInfo> => request<HomeInfo>("/api/home"),
  setHome: (newPath: string): Promise<HomeInfo> =>
    request<HomeInfo>("/api/home", { method: "POST", body: JSON.stringify({ path: newPath }) }),
  relaunch: (): Promise<{ ok: boolean }> =>
    request<{ ok: boolean }>("/api/relaunch", { method: "POST" }),
  markInboxRead: (input: { id?: string; botId?: string }): Promise<InboxView> =>
    request<InboxView>("/api/inbox/read", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  proactive: (botId: string): Promise<ProactiveView> =>
    request<ProactiveView>("/api/bots/" + encodeURIComponent(botId) + "/proactive"),
  updateProactiveConfig: (
    botId: string,
    patch: Partial<ProactiveConfigView>,
  ): Promise<ProactiveConfigView> =>
    request<ProactiveConfigView>(
      "/api/bots/" + encodeURIComponent(botId) + "/proactive/config",
      { method: "PATCH", body: JSON.stringify(patch) },
    ),
  acceptProactiveSuggestion: (
    botId: string,
    id: string,
  ): Promise<ProactiveSuggestionView> =>
    request<ProactiveSuggestionView>(
      "/api/bots/" +
        encodeURIComponent(botId) +
        "/proactive/" +
        encodeURIComponent(id) +
        "/accept",
      { method: "POST" },
    ),
  dismissProactiveSuggestion: (
    botId: string,
    id: string,
  ): Promise<ProactiveSuggestionView> =>
    request<ProactiveSuggestionView>(
      "/api/bots/" +
        encodeURIComponent(botId) +
        "/proactive/" +
        encodeURIComponent(id) +
        "/dismiss",
      { method: "POST" },
    ),
  login: (username: string, password: string): Promise<{ user: { id: string; name: string; role: string }; expiresAt: number }> =>
    request("/api/auth/login", { method: "POST", body: JSON.stringify({ username, password }) }),
  me: (): Promise<{ principal: { userId?: string; role?: string } | null }> =>
    request<{ principal: { userId?: string; role?: string } | null }>("/api/auth/me"),
  logout: (): Promise<void> => request<void>("/api/auth/logout", { method: "POST" }),
  pushStatus: (): Promise<PushStatusView> => request<PushStatusView>("/api/push/status"),
  pushSubscribe: (subscription: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  }): Promise<PushStatusView> =>
    request<PushStatusView>("/api/push/subscribe", {
      method: "POST",
      body: JSON.stringify({ subscription }),
    }),
  pushUnsubscribe: (endpoint: string): Promise<PushStatusView> =>
    request<PushStatusView>("/api/push/unsubscribe", {
      method: "POST",
      body: JSON.stringify({ endpoint }),
    }),
  pushTest: (): Promise<PushSendResult> => request<PushSendResult>("/api/push/test", { method: "POST" }),
  clientLog: (entry: {
    source: string;
    message: string;
    stack?: string;
    page?: string;
  }): Promise<{ ok: boolean }> =>
    request<{ ok: boolean }>("/api/client-log", {
      method: "POST",
      body: JSON.stringify(entry),
    }),
  connectors: (): Promise<{ connectors: ConnectorView[]; localDirs: string[] }> =>
    request<{ connectors: ConnectorView[]; localDirs: string[] }>("/api/connectors"),
  connectorInstall: (input: {
    url: string;
    ref?: string;
    subdir?: string;
    confirm?: boolean;
  }): Promise<{
    connectors: ConnectorView[];
    warnings: string[];
    skipped?: Array<{ id: string; reason: string }>;
  }> =>
    request("/api/connectors/install", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  connectorAddLocalDir: (dir: string): Promise<{ connectors: ConnectorView[] }> =>
    request("/api/connectors/local-dirs", { method: "POST", body: JSON.stringify({ path: dir }) }),
  connectorRemoveLocalDir: (dir: string): Promise<{ connectors: ConnectorView[] }> =>
    request("/api/connectors/local-dirs/" + encodeURIComponent(dir), { method: "DELETE" }),
  connectorSetEnabled: (id: string, enabled: boolean): Promise<{ connectors: ConnectorView[] }> =>
    request("/api/connectors/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify({ enabled }),
    }),
  connectorSetTrusted: (id: string, trusted: boolean): Promise<{ connectors: ConnectorView[] }> =>
    request("/api/connectors/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify({ trusted }),
    }),
  connectorRotateToken: (): Promise<{ connectors: ConnectorView[] }> =>
    request("/api/connectors/token", { method: "POST" }),
  connectorCheckUpdates: (): Promise<{ updates: ConnectorUpdateView[] }> =>
    request("/api/connectors/check-updates", { method: "POST" }),
  connectorUpdate: (id: string, force = false): Promise<{ connector: ConnectorView }> =>
    request("/api/connectors/" + encodeURIComponent(id) + "/update", {
      method: "POST",
      body: JSON.stringify({ force }),
    }),
  connectorRollback: (id: string): Promise<{ connector: ConnectorView }> =>
    request("/api/connectors/" + encodeURIComponent(id) + "/rollback", { method: "POST" }),
  connectorUninstall: (id: string): Promise<{ removed: boolean }> =>
    request("/api/connectors/" + encodeURIComponent(id), { method: "DELETE" }),
  /** 技能库：按 Windows / WSL 分组 */
  skills: (): Promise<SkillLibrariesView> => request<SkillLibrariesView>("/api/skills"),
  skill: (
    name: string,
    env: "windows" | "wsl" | "remote" = "windows",
    connectionId?: string,
  ): Promise<SkillView> =>
    request<SkillView>(
      "/api/skills/" +
        encodeURIComponent(name) +
        "?env=" +
        env +
        (connectionId ? "&connectionId=" + encodeURIComponent(connectionId) : ""),
    ),
  skillInstall: (input: {
    url: string;
    ref?: string;
    subdir?: string;
    confirm?: boolean;
  }): Promise<SkillInstallPreviewView | SkillInstallResultView> =>
    request<SkillInstallPreviewView | SkillInstallResultView>("/api/skills/install", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  skillRefresh: (): Promise<SkillLibrariesView> =>
    request<SkillLibrariesView>("/api/skills/refresh", { method: "POST" }),
  skillAddLocalDir: (
    path: string,
    env: "windows" | "wsl" = "windows",
  ): Promise<SkillLibrariesView> =>
    request<SkillLibrariesView>("/api/skills/local-dirs", {
      method: "POST",
      body: JSON.stringify({ path, env }),
    }),
  skillRemoveLocalDir: (
    path: string,
    env: "windows" | "wsl" = "windows",
  ): Promise<SkillLibrariesView> =>
    request<SkillLibrariesView>(
      "/api/skills/local-dirs/" + encodeURIComponent(path) + "?env=" + env,
      { method: "DELETE" },
    ),
  skillCheckUpdates: (): Promise<{ updates: SkillUpdateView[] }> =>
    request<{ updates: SkillUpdateView[] }>("/api/skills/check-updates", { method: "POST" }),
  skillUpdate: (name: string, force = false): Promise<{ skill: SkillSummaryView }> =>
    request<{ skill: SkillSummaryView }>(
      "/api/skills/" + encodeURIComponent(name) + "/update",
      { method: "POST", body: JSON.stringify({ force }) },
    ),
  skillRollback: (name: string): Promise<{ skill: SkillSummaryView }> =>
    request<{ skill: SkillSummaryView }>(
      "/api/skills/" + encodeURIComponent(name) + "/rollback",
      { method: "POST" },
    ),
  skillRemove: (name: string): Promise<{ removed: boolean }> =>
    request<{ removed: boolean }>("/api/skills/" + encodeURIComponent(name), {
      method: "DELETE",
    }),
  skillSaveContent: (name: string, content: string): Promise<SkillView> =>
    request<SkillView>("/api/skills/" + encodeURIComponent(name), {
      method: "PUT",
      body: JSON.stringify({ content }),
    }),
  pluginList: (): Promise<{ plugins: PluginView[] }> =>
    request<{ plugins: PluginView[] }>("/api/plugins"),
  pluginInstall: (input: Record<string, unknown>): Promise<{ plugins: PluginView[] }> =>
    request<{ plugins: PluginView[] }>("/api/plugins", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  pluginUninstall: (id: string): Promise<{ plugins: PluginView[] }> =>
    request<{ plugins: PluginView[] }>("/api/plugins/" + encodeURIComponent(id), { method: "DELETE" }),
  pluginSetTrusted: (id: string, trusted: boolean): Promise<{ plugins: PluginView[] }> =>
    request<{ plugins: PluginView[] }>("/api/plugins/" + encodeURIComponent(id) + "/trust", {
      method: "PATCH",
      body: JSON.stringify({ trusted }),
    }),
  pluginSetEnabled: (id: string, botId: string, enabled: boolean): Promise<{ plugins: PluginView[] }> =>
    request<{ plugins: PluginView[] }>("/api/plugins/" + encodeURIComponent(id) + "/enable", {
      method: "PATCH",
      body: JSON.stringify({ botId, enabled }),
    }),
  pluginRpc: <T = unknown>(id: string, method: string, params?: unknown): Promise<{ ok: true; result: T }> =>
    request<{ ok: true; result: T }>("/api/plugins/" + encodeURIComponent(id) + "/rpc", {
      method: "POST",
      body: JSON.stringify({ method, params }),
    }),
  pluginRestart: (id: string): Promise<{ plugins: PluginView[] }> =>
    request<{ plugins: PluginView[] }>("/api/plugins/" + encodeURIComponent(id) + "/restart", {
      method: "POST",
    }),
  pluginStop: (id: string): Promise<{ plugins: PluginView[] }> =>
    request<{ plugins: PluginView[] }>("/api/plugins/" + encodeURIComponent(id) + "/stop", {
      method: "POST",
    }),
  pluginSetGlobalEnabled: (id: string, enabled: boolean): Promise<{ plugins: PluginView[] }> =>
    request<{ plugins: PluginView[] }>("/api/plugins/" + encodeURIComponent(id) + "/enabled", {
      method: "PATCH",
      body: JSON.stringify({ enabled }),
    }),
  pluginLease: (
    id: string,
    action: "acquire" | "renew" | "release",
    leaseId?: string,
  ): Promise<PluginLeaseResult | { ok: true }> =>
    request<PluginLeaseResult | { ok: true }>(
      "/api/plugins/" + encodeURIComponent(id) + "/lease",
      {
        method: "POST",
        body: JSON.stringify({ action, ...(leaseId ? { leaseId } : {}) }),
      },
    ),
  pluginLogs: (id: string): Promise<{ logs: string[] }> =>
    request<{ logs: string[] }>("/api/plugins/" + encodeURIComponent(id) + "/logs"),
  mcpList: (): Promise<{ servers: McpServerView[] }> =>
    request<{ servers: McpServerView[] }>("/api/mcp"),
  mcpCreate: (input: Record<string, unknown>): Promise<{ servers: McpServerView[] }> =>
    request<{ servers: McpServerView[] }>("/api/mcp", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  mcpUpdate: (
    name: string,
    input: Record<string, unknown>,
  ): Promise<{ servers: McpServerView[] }> =>
    request<{ servers: McpServerView[] }>("/api/mcp/" + encodeURIComponent(name), {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  mcpSetEnabled: (name: string, enabled: boolean): Promise<{ servers: McpServerView[] }> =>
    request<{ servers: McpServerView[] }>("/api/mcp/" + encodeURIComponent(name), {
      method: "PATCH",
      body: JSON.stringify({ enabled }),
    }),
  mcpRemove: (name: string): Promise<{ servers: McpServerView[] }> =>
    request<{ servers: McpServerView[] }>("/api/mcp/" + encodeURIComponent(name), {
      method: "DELETE",
    }),
  mcpTest: (input: Record<string, unknown>): Promise<McpTestResultView> =>
    request<McpTestResultView>("/api/mcp/test", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  mcpRestart: (name: string): Promise<{ servers: McpServerView[] }> =>
    request<{ servers: McpServerView[] }>(
      "/api/mcp/" + encodeURIComponent(name) + "/restart",
      { method: "POST" },
    ),
  mcpAddDemo: (): Promise<{ servers: McpServerView[] }> =>
    request<{ servers: McpServerView[] }>("/api/mcp/demo", { method: "POST" }),
  mcpCatalog: (): Promise<{ presets: McpCatalogEntry[] }> =>
    request<{ presets: McpCatalogEntry[] }>("/api/mcp/catalog"),
  mcpImportPreview: (): Promise<{ sources: McpImportSourceView[] }> =>
    request<{ sources: McpImportSourceView[] }>("/api/mcp/import"),
  mcpImport: (input: {
    path: string;
    names?: string[];
    confirm: boolean;
  }): Promise<McpImportResultView> =>
    request<McpImportResultView>("/api/mcp/import", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  mcpReloadAll: (): Promise<{ servers: McpServerView[] }> =>
    request<{ servers: McpServerView[] }>("/api/mcp/reload", { method: "POST" }),
  scheduledTasks: (botId?: string): Promise<ScheduledTasksView> =>
    request<ScheduledTasksView>(
      "/api/scheduled-tasks" + (botId ? "?botId=" + encodeURIComponent(botId) : ""),
    ),
  scheduledTaskBots: (): Promise<BotOptionView[]> =>
    request<BotOptionView[]>("/api/scheduled-tasks/bots"),
  scheduledTaskPreview: (schedule: {
    repeat: ScheduleRepeat;
    time?: string;
    cron?: string;
    weekday?: number;
    endDate?: string;
  }): Promise<{ nextRunAt: number[] }> =>
    request<{ nextRunAt: number[] }>("/api/scheduled-tasks/preview", {
      method: "POST",
      body: JSON.stringify(schedule),
    }),
  scheduledTaskCreate: (input: ScheduledTaskInput): Promise<ScheduledTaskView> =>
    request<ScheduledTaskView>("/api/scheduled-tasks", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  scheduledTaskUpdate: (
    id: string,
    patch: Partial<ScheduledTaskInput>,
  ): Promise<ScheduledTaskView> =>
    request<ScheduledTaskView>("/api/scheduled-tasks/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  scheduledTaskDelete: (id: string): Promise<{ removed: boolean }> =>
    request<{ removed: boolean }>("/api/scheduled-tasks/" + encodeURIComponent(id), {
      method: "DELETE",
    }),
  scheduledTaskSetEnabled: (id: string, enabled: boolean): Promise<ScheduledTaskView> =>
    request<ScheduledTaskView>("/api/scheduled-tasks/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify({ enabled }),
    }),
  scheduledTaskRotateWebhookToken: (id: string): Promise<ScheduledTaskView> =>
    request<ScheduledTaskView>("/api/scheduled-tasks/" + encodeURIComponent(id) + "/webhook-token", {
      method: "POST",
    }),
  scheduledTaskRunNow: (id: string): Promise<ScheduledTaskRunView> =>
    request<ScheduledTaskRunView>("/api/scheduled-tasks/" + encodeURIComponent(id) + "/run", {
      method: "POST",
    }),
  workflows: (botId?: string): Promise<WorkflowsView> =>
    request<WorkflowsView>("/api/workflows" + (botId ? "?botId=" + encodeURIComponent(botId) : "")),
  workflowCreate: (input: Partial<WorkflowDefinition>): Promise<WorkflowDefinition> =>
    request<WorkflowDefinition>("/api/workflows", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  workflowUpdate: (id: string, patch: Partial<WorkflowDefinition>): Promise<WorkflowDefinition> =>
    request<WorkflowDefinition>("/api/workflows/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  workflowDelete: (id: string): Promise<{ removed: boolean }> =>
    request<{ removed: boolean }>("/api/workflows/" + encodeURIComponent(id), { method: "DELETE" }),
  workflowSetEnabled: (id: string, enabled: boolean): Promise<WorkflowDefinition> =>
    request<WorkflowDefinition>("/api/workflows/" + encodeURIComponent(id) + "/enabled", {
      method: "POST",
      body: JSON.stringify({ enabled }),
    }),
  workflowRun: (id: string): Promise<{ runId: string }> =>
    request<{ runId: string }>("/api/workflows/" + encodeURIComponent(id) + "/run", {
      method: "POST",
    }),
  workflowRetry: (runId: string): Promise<WorkflowRunView> =>
    request<WorkflowRunView>("/api/workflow-runs/" + encodeURIComponent(runId) + "/retry", {
      method: "POST",
    }),
  workflowCancel: (runId: string): Promise<WorkflowRunView> =>
    request<WorkflowRunView>("/api/workflow-runs/" + encodeURIComponent(runId) + "/cancel", {
      method: "POST",
    }),

  // —— 个人助理工作台：每日记录、文档、网页任务、站点账号、活动审计与策略 ——
  botJournal: (botId: string, limit = 100): Promise<JournalView> =>
    request<JournalView>(botPath(botId) + "/memory/journal?limit=" + limit),
  recordJournal: (
    botId: string,
    input: JournalRecordInput,
  ): Promise<{ episode: unknown; created: boolean; date: string }> =>
    request(botPath(botId) + "/memory/journal", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  documents: (query = ""): Promise<{ documents: DocumentView[] }> =>
    request<{ documents: DocumentView[] }>(
      "/api/documents" + (query.trim() ? "?q=" + encodeURIComponent(query.trim()) : ""),
    ),
  document: (id: string): Promise<{ document: DocumentView }> =>
    request<{ document: DocumentView }>("/api/documents/" + encodeURIComponent(id)),
  saveDocument: (input: {
    name: string;
    title?: string;
    mime?: string;
    tags?: string[];
    format?: "md" | "txt" | "csv" | "json" | "docx" | "xlsx";
    text?: string;
    contentBase64?: string;
    rows?: string[][];
  }): Promise<{ document: DocumentView }> =>
    request<{ document: DocumentView }>("/api/documents", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateDocument: (
    id: string,
    input: {
      text?: string;
      contentBase64?: string;
      title?: string;
      name?: string;
      tags?: string[];
    },
  ): Promise<{ document: DocumentView }> =>
    request<{ document: DocumentView }>("/api/documents/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  deleteDocument: (id: string): Promise<{ ok: boolean }> =>
    request<{ ok: boolean }>("/api/documents/" + encodeURIComponent(id), { method: "DELETE" }),
  readDocumentText: (id: string): Promise<DocumentTextResultView> =>
    request<DocumentTextResultView>("/api/documents/" + encodeURIComponent(id) + "/text"),
  documentDownloadUrl: (id: string): string =>
    "/api/documents/" + encodeURIComponent(id) + "/download",
  documentVersionDownloadUrl: (id: string, versionId: string): string =>
    "/api/documents/" +
    encodeURIComponent(id) +
    "/versions/" +
    encodeURIComponent(versionId) +
    "/download",

  siteAccounts: (botId?: string): Promise<{ accounts: BrowserSiteAccountView[] }> =>
    request<{ accounts: BrowserSiteAccountView[] }>(
      "/api/browser/site-accounts" +
        (botId ? "?botId=" + encodeURIComponent(botId) : ""),
    ),
  saveSiteAccount: (
    input: BrowserSiteAccountInput & { id?: string },
  ): Promise<{ account: BrowserSiteAccountView }> =>
    request<{ account: BrowserSiteAccountView }>("/api/browser/site-accounts", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateSiteAccount: (
    id: string,
    input: Partial<BrowserSiteAccountInput>,
  ): Promise<{ account: BrowserSiteAccountView }> =>
    request<{ account: BrowserSiteAccountView }>(
      "/api/browser/site-accounts/" + encodeURIComponent(id),
      { method: "PATCH", body: JSON.stringify(input) },
    ),
  deleteSiteAccount: (id: string): Promise<{ ok: boolean }> =>
    request<{ ok: boolean }>("/api/browser/site-accounts/" + encodeURIComponent(id), {
      method: "DELETE",
    }),

  webJobs: (filter: { botId?: string; status?: string; limit?: number } = {}): Promise<{ jobs: WebJobView[] }> => {
    const params = new URLSearchParams();
    if (filter.botId) params.set("botId", filter.botId);
    if (filter.status) params.set("status", filter.status);
    if (filter.limit) params.set("limit", String(filter.limit));
    const qs = params.toString();
    return request<{ jobs: WebJobView[] }>("/api/web-jobs" + (qs ? "?" + qs : ""));
  },
  webJob: (id: string): Promise<{ job: WebJobView }> =>
    request<{ job: WebJobView }>("/api/web-jobs/" + encodeURIComponent(id)),
  createWebJob: (input: {
    title: string;
    goal: string;
    botId?: string;
    domain?: string;
    accountId?: string;
    url?: string;
    steps?: Array<{ title: string }>;
  }): Promise<{ job: WebJobView }> =>
    request<{ job: WebJobView }>("/api/web-jobs", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateWebJob: (
    id: string,
    patch: {
      title?: string;
      goal?: string;
      domain?: string;
      accountId?: string;
      url?: string;
      status?: WebJobStatus;
      currentStepId?: string;
      handoffId?: string;
      error?: string;
      turnId?: string;
      checkpoint?: { url?: string; spaceId?: string; tabId?: string; note?: string };
      steps?: Array<{ id?: string; title?: string; status?: string; note?: string }>;
    },
  ): Promise<{ job: WebJobView }> =>
    request<{ job: WebJobView }>("/api/web-jobs/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  cancelWebJob: (id: string): Promise<{ job: WebJobView }> =>
    request<{ job: WebJobView }>("/api/web-jobs/" + encodeURIComponent(id) + "/cancel", {
      method: "POST",
    }),

  sitePlaybooks: (domain?: string): Promise<{ playbooks: SitePlaybookView[] }> =>
    request<{ playbooks: SitePlaybookView[] }>(
      "/api/site-playbooks" + (domain ? "?domain=" + encodeURIComponent(domain) : ""),
    ),
  saveSitePlaybook: (input: {
    id?: string;
    domain: string;
    name: string;
    loginType?: SitePlaybookView["loginType"];
    notes?: string;
    risk?: SitePlaybookView["risk"];
    steps?: SitePlaybookStep[];
  }): Promise<{ playbook: SitePlaybookView }> =>
    request<{ playbook: SitePlaybookView }>("/api/site-playbooks", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  deleteSitePlaybook: (id: string): Promise<{ ok: boolean }> =>
    request<{ ok: boolean }>("/api/site-playbooks/" + encodeURIComponent(id), {
      method: "DELETE",
    }),

  activity: (
    filter: { kind?: string; botId?: string; query?: string; limit?: number } = {},
  ): Promise<{ entries: ActivityEntry[] }> => {
    const params = new URLSearchParams();
    if (filter.kind) params.set("kind", filter.kind);
    if (filter.botId) params.set("botId", filter.botId);
    if (filter.query) params.set("query", filter.query);
    if (filter.limit) params.set("limit", String(filter.limit));
    const qs = params.toString();
    return request<{ entries: ActivityEntry[] }>("/api/activity" + (qs ? "?" + qs : ""));
  },
  actionPolicy: (): Promise<{ policy: ActionPolicyView }> =>
    request<{ policy: ActionPolicyView }>("/api/action-policy"),
  updateActionPolicy: (input: {
    mode?: ActionPolicyView["mode"];
    rules?: ActionPolicyRule[];
  }): Promise<{ policy: ActionPolicyView }> =>
    request<{ policy: ActionPolicyView }>("/api/action-policy", {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  decideActionPolicy: (input: {
    action: PolicyAction;
    domain?: string;
  }): Promise<{ decision: ActionDecision }> =>
    request<{ decision: ActionDecision }>("/api/action-policy/decide", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  emergencyStop: (): Promise<{ ok: boolean; canceledJobs: number; pausedSpaces: number }> =>
    request<{ ok: boolean; canceledJobs: number; pausedSpaces: number }>(
      "/api/browser/emergency-stop",
      { method: "POST" },
    ),

  // ── 群聊房间 ──────────────────────────────────────────────────────────────
  rooms: (): Promise<{ rooms: RoomSummary[] }> => request<{ rooms: RoomSummary[] }>("/api/rooms"),
  roomCandidates: (): Promise<{ bots: RoomCandidateBot[] }> =>
    request<{ bots: RoomCandidateBot[] }>("/api/rooms/candidates"),
  createRoom: (input: RoomCreateInput): Promise<{ room: RoomView }> =>
    request<{ room: RoomView }>("/api/rooms", { method: "POST", body: JSON.stringify(input) }),
  room: (roomId: string): Promise<{ room: RoomView }> =>
    request<{ room: RoomView }>("/api/rooms/" + encodeURIComponent(roomId)),
  updateRoom: (roomId: string, input: RoomUpdateInput): Promise<{ room: RoomView }> =>
    request<{ room: RoomView }>("/api/rooms/" + encodeURIComponent(roomId), {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  deleteRoom: (roomId: string): Promise<{ ok: boolean }> =>
    request<{ ok: boolean }>("/api/rooms/" + encodeURIComponent(roomId), { method: "DELETE" }),
  roomTimeline: (roomId: string, beforeSeq?: number, limit = 20): Promise<RoomTimelineView> => {
    const params = new URLSearchParams();
    if (beforeSeq !== undefined) params.set("beforeSeq", String(beforeSeq));
    params.set("limit", String(limit));
    return request<RoomTimelineView>(
      "/api/rooms/" + encodeURIComponent(roomId) + "/timeline?" + params.toString(),
    );
  },
  postRoomMessage: (roomId: string, input: RoomPostCreateInput): Promise<RoomPostCreateResult> =>
    request<RoomPostCreateResult>("/api/rooms/" + encodeURIComponent(roomId) + "/posts", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  stopRoom: (roomId: string, turnId?: string): Promise<RoomStopResult> =>
    request<RoomStopResult>("/api/rooms/" + encodeURIComponent(roomId) + "/stop", {
      method: "POST",
      body: JSON.stringify(turnId ? { turnId } : {}),
    }),
  markRoomRead: (roomId: string, throughSeq: number): Promise<{ room: RoomView }> =>
    request<{ room: RoomView }>("/api/rooms/" + encodeURIComponent(roomId) + "/read", {
      method: "POST",
      body: JSON.stringify({ throughSeq }),
    }),
  retryRoomTurn: (roomId: string, turnId: string): Promise<{ root: RoomRootView }> =>
    request<{ root: RoomRootView }>(
      "/api/rooms/" + encodeURIComponent(roomId) + "/turns/" + encodeURIComponent(turnId) + "/retry",
      { method: "POST", body: "{}" },
    ),
  wakeRoomMember: (roomId: string, rootId: string, botId: string): Promise<{ root: RoomRootView }> =>
    request<{ root: RoomRootView }>(
      "/api/rooms/" + encodeURIComponent(roomId) + "/posts/" + encodeURIComponent(rootId) + "/wake",
      { method: "POST", body: JSON.stringify({ botId }) },
    ),
  uploadRoomFile: async (roomId: string, file: File): Promise<AttachmentView> => {
    const response = await rawFetch(
      "/api/rooms/" + encodeURIComponent(roomId) + "/uploads?name=" + encodeURIComponent(file.name || "file"),
      {
        method: "POST",
        credentials: "same-origin",
        headers: {
          Accept: "application/json",
          "Content-Type": file.type || "application/octet-stream",
        },
        body: file,
      },
    );
    if (!response.ok) throw await responseError(response);
    return (await response.json()) as AttachmentView;
  },
  roomAttachmentUrl: (roomId: string, path: string): string =>
    "/api/rooms/" + encodeURIComponent(roomId) + "/uploads?path=" + encodeURIComponent(path),
};
