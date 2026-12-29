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

const WEEKDAY_LABEL = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 会话列表时间：今天 HH:mm，昨天，七天内星期几，更早显示日期。 */
export function conversationTimeLabel(ts: number, now = Date.now()): string {
  const date = new Date(ts);
  if (sameCalendarDay(ts, now)) return formatClock(ts);
  const dayDiff = Math.round((startOfDay(now) - startOfDay(ts)) / 86_400_000);
  if (dayDiff === 1) return "昨天";
  if (dayDiff > 1 && dayDiff < 7) return WEEKDAY_LABEL[date.getDay()] ?? "";
  return date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

/** 聊天时间分隔：今天 HH:mm，昨天 HH:mm，七天内 星期X HH:mm，更早 日期 时间。 */
export function messageTimeLabel(ts: number, now = Date.now()): string {
  const date = new Date(ts);
  const clock = formatClock(ts);
  if (sameCalendarDay(ts, now)) return clock;
  const dayDiff = Math.round((startOfDay(now) - startOfDay(ts)) / 86_400_000);
  if (dayDiff === 1) return `昨天 ${clock}`;
  if (dayDiff > 1 && dayDiff < 7) return `${WEEKDAY_LABEL[date.getDay()] ?? ""} ${clock}`;
  return `${date.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" })} ${clock}`;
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
