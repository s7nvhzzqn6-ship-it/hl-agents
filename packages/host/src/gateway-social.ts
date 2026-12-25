/**
 * Host → Gateway 主 Bot 社交客户端：
 * - 使用本机 Host 凭证（x-host-id / x-host-secret）调用 Gateway 的 /api/host/social/* 接口；
 * - 不接触、不暴露用户 cookie；只在当前已绑定 Gateway 且本机是该用户主电脑时可用；
 * - 供主 Bot 内置工具查询好友在线状态与以主 Bot 身份发送私聊。
 */
import type { HostSendDmResult, HostSocialOverviewView } from "@hl/contracts";

export class GatewaySocialError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "GatewaySocialError";
    this.status = status;
    this.code = code;
  }
}

export interface GatewaySocialClientOptions {
  /** 当前 Gateway 地址（动态读取，未配置/已解绑时返回空） */
  url: () => string | undefined;
  /** 当前本机 Host 凭证（动态读取，未绑定时返回 null） */
  credentials: () => { hostId: string; hostSecret: string } | null;
  /** 当前账号 owner 的兜底 userId（多用户主机上 Bot 自带 ownerUserId 时优先用 Bot 的） */
  ownerUserId?: () => string | undefined;
  fetchImpl?: typeof fetch;
  logger?: (event: Record<string, unknown>) => void;
}

export interface GatewaySocialClient {
  configured(): boolean;
  overview(ownerUserId?: string): Promise<HostSocialOverviewView>;
  sendDm(input: {
    ownerUserId?: string;
    botId: string;
    friendUserId: string;
    content: string;
    clientMessageId?: string;
  }): Promise<HostSendDmResult>;
}

export function createGatewaySocialClient(options: GatewaySocialClientOptions): GatewaySocialClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  let cachedSelfOwner: string | undefined;
  let cachedSelfKey = "";

  const baseUrl = (): string | undefined => options.url()?.trim().replace(/\/$/, "") || undefined;

  const configured = (): boolean => Boolean(baseUrl() && options.credentials());

  async function request<T>(
    pathname: string,
    init: { method: "GET" | "POST"; body?: unknown } = { method: "GET" },
  ): Promise<T> {
    const base = baseUrl();
    const creds = options.credentials();
    if (!base || !creds) {
      throw new GatewaySocialError(
        0,
        "GATEWAY_NOT_CONNECTED",
        "当前未连接 Gateway（或本机 Host 尚未绑定账号），无法访问好友与私聊",
      );
    }
    let res: Response;
    try {
      res = await fetchImpl(base + pathname, {
        method: init.method,
        headers: {
          "x-host-id": creds.hostId,
          "x-host-secret": creds.hostSecret,
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new GatewaySocialError(
        0,
        "GATEWAY_UNREACHABLE",
        "无法连接 Gateway：" + (error instanceof Error ? error.message : String(error)),
      );
    }
    const text = await res.text().catch(() => "");
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      const error = (data as { error?: { code?: string; message?: string } } | null)?.error;
      const code =
        error?.code ?? (res.status === 401 ? "INVALID_HOST_SECRET" : "GATEWAY_HTTP_" + res.status);
      const message =
        error?.message ??
        (res.status === 401
          ? "本机 Host 凭证已失效，请在桌面端重新登录 Gateway"
          : "Gateway 请求失败（HTTP " + res.status + "）");
      throw new GatewaySocialError(res.status, code, message);
    }
    if (data === null || typeof data !== "object") {
      throw new GatewaySocialError(502, "INVALID_RESPONSE", "Gateway 返回了无效响应");
    }
    return data as T;
  }

  async function resolveOwner(explicit?: string): Promise<string> {
    const given = explicit?.trim();
    if (given) return given;
    const fallback = options.ownerUserId?.()?.trim();
    if (fallback) return fallback;
    const base = baseUrl();
    const creds = options.credentials();
    if (!base || !creds) {
      throw new GatewaySocialError(0, "GATEWAY_NOT_CONNECTED", "当前未连接 Gateway（或本机 Host 尚未绑定账号）");
    }
    const selfKey = base + "|" + creds.hostId + "|" + creds.hostSecret;
    if (cachedSelfOwner && cachedSelfKey === selfKey) return cachedSelfOwner;
    // 兜底：向 Gateway 查询本机 Host 的 ownerUserId（旧的无 owner 主 Bot）
    try {
      const res = await fetchImpl(base + "/api/host/self", {
        method: "GET",
        headers: { "x-host-id": creds.hostId, "x-host-secret": creds.hostSecret },
        signal: AbortSignal.timeout(5000),
      });
      const payload = (await res.json().catch(() => null)) as { host?: { ownerUserId?: unknown } } | null;
      const owner = typeof payload?.host?.ownerUserId === "string" ? payload.host.ownerUserId : undefined;
      if (!res.ok || !owner) {
        throw new GatewaySocialError(res.status || 502, "OWNER_UNKNOWN", "无法确定主 Bot 归属账号");
      }
      cachedSelfOwner = owner;
      cachedSelfKey = selfKey;
      return owner;
    } catch (error) {
      if (error instanceof GatewaySocialError) throw error;
      throw new GatewaySocialError(0, "GATEWAY_UNREACHABLE", "无法确定主 Bot 归属账号（Gateway 不可达）");
    }
  }

  return {
    configured,
    async overview(ownerUserId?: string): Promise<HostSocialOverviewView> {
      const owner = await resolveOwner(ownerUserId);
      return await request<HostSocialOverviewView>(
        "/api/host/social/overview?ownerUserId=" + encodeURIComponent(owner),
        { method: "GET" },
      );
    },
    async sendDm(input): Promise<HostSendDmResult> {
      const owner = await resolveOwner(input.ownerUserId);
      return await request<HostSendDmResult>("/api/host/social/dm", {
        method: "POST",
        body: {
          ownerUserId: owner,
          botId: input.botId,
          friendUserId: input.friendUserId,
          content: input.content,
          ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
        },
      });
    },
  };
}
