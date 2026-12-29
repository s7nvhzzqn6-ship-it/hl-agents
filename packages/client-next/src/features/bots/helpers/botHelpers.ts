import type { BotProposalView, BotUiDescriptor } from "@hl/contracts";

export function trustLabel(trust: string): string {
  if (trust === "owner") return "所有者";
  if (trust === "trusted") return "受信任";
  if (trust === "known") return "已知";
  if (trust === "external") return "外部";
  return trust;
}

export function runningOnLabel(runningOn: string): string {
  if (runningOn === "local") return "本机";
  if (runningOn === "remote") return "SSH 远端";
  if (runningOn === "node") return "远端节点";
  return runningOn;
}

export function toolRiskTone(risk: string): "neutral" | "info" | "success" | "warning" | "danger" {
  const value = risk.toLowerCase();
  if (value.includes("high") || value.includes("danger") || value.includes("critical")) return "danger";
  if (value.includes("medium") || value.includes("warn")) return "warning";
  if (value.includes("low") || value.includes("safe") || value.includes("read")) return "success";
  return "neutral";
}

/** 兼容旧 Bot 的身份色：ui.settingsTabs 存在时按旧 Tab key 裁剪部分能力页；新端默认展示全部。 */
export function visibleTabKeys(ui?: BotUiDescriptor): Set<string> | null {
  if (!ui || !Array.isArray(ui.settingsTabs) || ui.settingsTabs.length === 0) return null;
  const allowed = new Set(ui.settingsTabs);
  const visible = new Set<string>([
    "overview",
    "identity",
    "deployment",
    "checkpoints",
    "templates",
    "danger",
  ]);
  if (allowed.has("general") || allowed.has("soul")) visible.add("prompt");
  if (allowed.has("tools")) visible.add("tools");
  if (allowed.has("skills")) visible.add("skills");
  if (allowed.has("mcp")) visible.add("mcp");
  if (allowed.has("connectors")) visible.add("connectors");
  if (allowed.has("codeAgent")) visible.add("codeAgent");
  if (allowed.has("learning")) visible.add("learning");
  return visible;
}

export function formatDateTime(value: string | number | undefined): string {
  if (value === undefined || value === "") return "—";
  const numeric = typeof value === "number" || /^\d+$/.test(String(value)) ? Number(value) : NaN;
  const date = Number.isFinite(numeric) ? new Date(numeric) : new Date(value);
  if (!Number.isFinite(date.getTime())) return String(value);
  return date.toLocaleString("zh-CN", { hour12: false });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function proposalStatusLabel(proposal: BotProposalView): string {
  if (proposal.status === "accepted") return "已接受";
  if (proposal.status === "declined") return "已拒绝";
  return "待决定";
}
