import { ApiError, GatewayApiError } from "../../core/index.ts";

export type GatewayStatus = "loading" | "ready" | "unconfigured" | "signed-out" | "error";

export type GatewayFailure =
  | { kind: "unconfigured"; message: string | null }
  | { kind: "signed-out"; message: null };

/** 统一识别 Gateway 未配置 / 登录失效，页面据此显示友好的空状态而不是红色报错。 */
export function classifyGatewayError(caught: unknown): GatewayFailure | null {
  if (caught instanceof GatewayApiError || caught instanceof ApiError) {
    const code = caught.code;
    if (caught.status === 401 || code === "UNAUTHENTICATED" || code === "AUTH_REQUIRED") {
      return { kind: "signed-out", message: null };
    }
    if (
      code === "GATEWAY_NOT_CONFIGURED" ||
      code === "_GATEWAY_NOT_CONFIGURED" ||
      code === "GATEWAY_UNREACHABLE"
    ) {
      return { kind: "unconfigured", message: caught.message || null };
    }
  }
  return null;
}

export function errorMessage(caught: unknown, fallback = "操作失败"): string {
  if (caught instanceof Error && caught.message) return caught.message;
  if (typeof caught === "string" && caught) return caught;
  return fallback;
}

export function formatClock(ts: number): string {
  return new Date(ts).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function formatDateTime(ts: number): string {
  const date = new Date(ts);
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function sameCalendarDay(a: number, b: number): boolean {
  const left = new Date(a);
  const right = new Date(b);
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}

export function dayLabel(ts: number): string {
  const date = new Date(ts);
  const now = new Date();
  if (sameCalendarDay(ts, now.getTime())) return "今天";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameCalendarDay(ts, yesterday.getTime())) return "昨天";
  return date.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
}

const ROLE_LABEL: Record<string, string> = {
  owner: "所有者",
  admin: "管理员",
  member: "成员",
  viewer: "访客",
};

export function roleLabel(role: string): string {
  return ROLE_LABEL[role] ?? role;
}

export function expiryLabel(at: number): string {
  const days = Math.max(0, Math.ceil((at - Date.now()) / (24 * 3600_000)));
  return days <= 0 ? "即将过期" : `${days} 天后过期`;
}
