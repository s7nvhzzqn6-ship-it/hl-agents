import type {
  BotDetail,
  BotSummary,
  SessionMeta,
  SessionSnapshot,
  StartTurnResult,
  WebMeta,
} from "@hl/web/protocol";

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

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set("Accept", "application/json");
  if (init?.body !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers,
  });
  if (!response.ok) {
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
    throw new ApiError(response.status, code, message, retryable);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

function botPath(botId: string): string {
  return "/api/bots/" + encodeURIComponent(botId);
}

export const api = {
  meta: (): Promise<WebMeta> => request<WebMeta>("/api/meta"),
  bots: (): Promise<BotSummary[]> => request<BotSummary[]>("/api/bots"),
  bot: (botId: string): Promise<BotDetail> => request<BotDetail>(botPath(botId)),
  sessions: (botId: string): Promise<SessionMeta[]> =>
    request<SessionMeta[]>(botPath(botId) + "/sessions"),
  createSession: (botId: string, title = "New chat"): Promise<SessionMeta> =>
    request<SessionMeta>(botPath(botId) + "/sessions", {
      method: "POST",
      body: JSON.stringify({ title }),
    }),
  session: (sessionId: string, limit = 50, before?: string): Promise<SessionSnapshot> => {
    const query = "?limit=" + limit + (before ? "&before=" + encodeURIComponent(before) : "");
    return request<SessionSnapshot>("/api/sessions/" + encodeURIComponent(sessionId) + query);
  },
  startTurn: (
    sessionId: string,
    input: string,
    clientTurnId: string,
  ): Promise<StartTurnResult> =>
    request<StartTurnResult>("/api/sessions/" + encodeURIComponent(sessionId) + "/turns", {
      method: "POST",
      body: JSON.stringify({ input, clientTurnId }),
    }),
  cancel: (sessionId: string): Promise<{ turnId: string }> =>
    request<{ turnId: string }>("/api/sessions/" + encodeURIComponent(sessionId) + "/cancel", {
      method: "POST",
    }),
  rename: (sessionId: string, title: string): Promise<SessionMeta> =>
    request<SessionMeta>("/api/sessions/" + encodeURIComponent(sessionId), {
      method: "PATCH",
      body: JSON.stringify({ title }),
    }),
  remove: (sessionId: string): Promise<void> =>
    request<void>("/api/sessions/" + encodeURIComponent(sessionId), { method: "DELETE" }),
  logout: (): Promise<void> => request<void>("/api/auth/logout", { method: "POST" }),
  toolOutput: async (sessionId: string, callId: string): Promise<string> => {
    const response = await fetch(
      "/api/sessions/" + encodeURIComponent(sessionId) + "/tools/" + encodeURIComponent(callId),
      { credentials: "same-origin" },
    );
    if (!response.ok) throw new ApiError(response.status, "TOOL_OUTPUT", "tool output not found");
    return await response.text();
  },
};
