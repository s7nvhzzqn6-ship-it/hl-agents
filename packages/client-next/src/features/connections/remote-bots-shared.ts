import type { CodeAgentProvidersView } from "@hl/contracts";
import { api, ApiError } from "../../core/index.ts";
import { errorMessage } from "./utils.ts";

export type NodesResult = Awaited<ReturnType<typeof api.nodes>>;
export type AgentsResult = CodeAgentProvidersView;
export type BadgeTone = "neutral" | "info" | "success" | "warning" | "danger" | "brand" | "outline";
export type AgentEnv = "windows" | "wsl" | "remote";

export const ENV_LABEL: Record<AgentEnv, string> = {
  windows: "本机 Windows",
  wsl: "WSL",
  remote: "远端环境",
};

export function friendlyError(caught: unknown, fallback: string): string {
  if (caught instanceof ApiError) {
    if (caught.status === 403 || caught.code === "FORBIDDEN") return "需要所有者或管理员权限";
    if (
      caught.status === 401 ||
      caught.code === "UNAUTHENTICATED" ||
      caught.code === "AUTH_REQUIRED"
    ) {
      return "登录已过期，请重新登录";
    }
    if (caught.code === "INVALID_ARGS") return "请求参数不合法";
    return caught.message || fallback;
  }
  return errorMessage(caught, fallback);
}

export function agentStatusLabel(status: string): string {
  switch (status) {
    case "ready":
      return "就绪";
    case "needs-auth":
      return "需要登录";
    case "not-installed":
      return "未安装";
    case "error":
      return "异常";
    default:
      return status;
  }
}

export function agentTone(status: string): BadgeTone {
  if (status === "ready") return "success";
  if (status === "needs-auth") return "warning";
  if (status === "error") return "danger";
  return "neutral";
}

export async function copyText(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
}
