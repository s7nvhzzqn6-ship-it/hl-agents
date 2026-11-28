import type {
  AttachmentView,
  BotDetail,
  BotSettingsView,
  BotSummary,
  ConversationSnapshot,
  InboxView,
  MemoryEpisodesView,
  MemoryFactsView,
  RemoteInfo,
  SettingsView,
  SpecialistCreatePreview,
  SpecialistDetailView,
  SpecialistDraftInput,
  SpecialistView,
  StartTurnResult,
  TaskView,
  WebMeta,
} from "@hl/protocol";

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

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set("Accept", "application/json");
  if (init?.body !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers,
  });
  if (!response.ok) throw await responseError(response);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

function botPath(botId: string): string {
  return "/api/bots/" + encodeURIComponent(botId);
}

export interface MemoryCommit {
  hash: string;
  subject: string;
  date: string;
}

export const api = {
  meta: (): Promise<WebMeta> => request<WebMeta>("/api/meta"),
  bots: (): Promise<BotSummary[]> => request<BotSummary[]>("/api/bots"),
  createBot: (input: { name: string; purpose?: string }): Promise<BotSummary> =>
    request<BotSummary>("/api/bots", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  bot: (botId: string): Promise<BotDetail> => request<BotDetail>(botPath(botId)),
  specialists: (): Promise<SpecialistView[]> => request<SpecialistView[]>("/api/specialists"),
  specialist: (botId: string): Promise<SpecialistDetailView> =>
    request<SpecialistDetailView>("/api/specialists/" + encodeURIComponent(botId)),
  previewSpecialist: (
    input: SpecialistDraftInput & { rationale?: string },
  ): Promise<SpecialistCreatePreview> =>
    request<SpecialistCreatePreview>("/api/specialists", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  createSpecialist: (token: string): Promise<SpecialistDetailView> =>
    request<SpecialistDetailView>("/api/specialists", {
      method: "POST",
      body: JSON.stringify({ token, confirmed: true }),
    }),
  tasks: (filter: { status?: string; assigneeId?: string; limit?: number } = {}): Promise<TaskView[]> => {
    const query = new URLSearchParams();
    if (filter.status) query.set("status", filter.status);
    if (filter.assigneeId) query.set("assigneeId", filter.assigneeId);
    if (filter.limit) query.set("limit", String(filter.limit));
    const suffix = query.toString();
    return request<TaskView[]>("/api/tasks" + (suffix ? "?" + suffix : ""));
  },
  task: (taskId: string): Promise<TaskView> =>
    request<TaskView>("/api/tasks/" + encodeURIComponent(taskId)),
  conversation: (botId: string, limit = 50, before?: string): Promise<ConversationSnapshot> => {
    const query = "?limit=" + limit + (before ? "&before=" + encodeURIComponent(before) : "");
    return request<ConversationSnapshot>(botPath(botId) + "/conversation" + query);
  },
  startTurn: (
    botId: string,
    input: string,
    clientTurnId: string,
    attachments?: AttachmentView[],
  ): Promise<StartTurnResult> =>
    request<StartTurnResult>(botPath(botId) + "/turns", {
      method: "POST",
      body: JSON.stringify({ input, clientTurnId, attachments }),
    }),
  upload: async (botId: string, file: File): Promise<AttachmentView> => {
    const response = await fetch(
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
  attachmentUrl: (botId: string, path: string): string =>
    botPath(botId) + "/uploads?path=" + encodeURIComponent(path),
  cancel: (botId: string): Promise<{ turnId: string }> =>
    request<{ turnId: string }>(botPath(botId) + "/cancel", { method: "POST" }),
  toolOutput: async (botId: string, callId: string): Promise<string> => {
    const response = await fetch(
      botPath(botId) + "/tools/" + encodeURIComponent(callId),
      { credentials: "same-origin" },
    );
    if (!response.ok) throw new ApiError(response.status, "TOOL_OUTPUT", "tool output not found");
    return await response.text();
  },
  settings: (): Promise<SettingsView> => request<SettingsView>("/api/settings"),
  updateSettings: (input: {
    models?: Array<{
      name: string;
      provider: "deepseek" | "openai";
      model: string;
      baseUrl: string;
      apiKey?: string;
    }>;
    model?: string;
    defaultMaxSteps?: number;
    defaultMaxToolCalls?: number;
    defaultWorkspace?: string;
    hostName?: string;
  }): Promise<SettingsView> =>
    request<SettingsView>("/api/settings", {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  botSettings: (botId: string): Promise<BotSettingsView> =>
    request<BotSettingsView>(botPath(botId) + "/settings"),
  updateBotSettings: (
    botId: string,
    input: {
      name?: string;
      workspace?: string;
      model?: string;
      soul?: string;
      maxSteps?: number;
      maxToolCalls?: number;
      enabledTools?: string[];
    },
  ): Promise<BotSettingsView> =>
    request<BotSettingsView>(botPath(botId) + "/settings", {
      method: "PATCH",
      body: JSON.stringify(input),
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
  botMemoryEpisodes: (botId: string, limit = 50): Promise<MemoryEpisodesView> =>
    request<MemoryEpisodesView>(botPath(botId) + "/memory/episodes?limit=" + limit),
  inbox: (): Promise<InboxView> => request<InboxView>("/api/inbox"),
  remote: (): Promise<RemoteInfo> => request<RemoteInfo>("/api/remote"),
  markInboxRead: (input: { id?: string; botId?: string }): Promise<InboxView> =>
    request<InboxView>("/api/inbox/read", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  logout: (): Promise<void> => request<void>("/api/auth/logout", { method: "POST" }),
};
