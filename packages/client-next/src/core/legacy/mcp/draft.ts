import type { McpServerView } from "@hl/contracts";

export const STATE_META: Record<string, { label: string; dot: string; chip: string }> = {
  connected: { label: "已连接", dot: "bg-emerald-400", chip: "bg-emerald-500/10 text-emerald-700" },
  connecting: { label: "连接中", dot: "bg-amber-400", chip: "bg-amber-500/10 text-amber-700" },
  error: { label: "错误", dot: "bg-rose-400", chip: "bg-rose-500/10 text-rose-700" },
  disabled: { label: "已停用", dot: "bg-zinc-300", chip: "bg-black/[0.05] text-zinc-500" },
};

export const SOURCE_META: Record<string, { label: string; chip: string }> = {
  config: { label: "配置文件", chip: "bg-sky-500/10 text-sky-700" },
  dir: { label: "目录", chip: "bg-teal-500/10 text-teal-700" },
  web: { label: "页面", chip: "bg-violet-500/10 text-violet-700" },
};

export interface Draft {
  name: string;
  transport: "stdio" | "http";
  command: string;
  args: string;
  env: string;
  cwd: string;
  url: string;
  headers: string;
  timeoutMs: string;
  allowTools: string;
  denyTools: string;
  allowDestructive: boolean;
  allowPrivate: boolean;
}

export function emptyDraft(): Draft {
  return {
    name: "",
    transport: "stdio",
    command: "",
    args: "",
    env: "",
    cwd: "",
    url: "",
    headers: "",
    timeoutMs: "30000",
    allowTools: "",
    denyTools: "",
    allowDestructive: false,
    allowPrivate: false,
  };
}

export function draftFrom(server: McpServerView): Draft {
  return {
    name: server.name,
    transport: server.transport,
    command: server.command ?? "",
    args: (server.args ?? []).join("\n"),
    env: "",
    cwd: server.cwd ?? "",
    url: server.url ?? "",
    headers: "",
    timeoutMs: server.timeoutMs ? String(server.timeoutMs) : "30000",
    allowTools: (server.allowTools ?? []).join(", "),
    denyTools: (server.denyTools ?? []).join(", "),
    allowDestructive: server.allowDestructive !== false,
    allowPrivate: server.allowPrivate === true,
  };
}

export function lines(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function splitList(value: string): string[] {
  return value
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parsePairs(value: string, separator: "=" | ":"): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of lines(value)) {
    const index = line.indexOf(separator);
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    const item = line.slice(index + 1).trim();
    if (key && item) out[key] = item;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function buildConfig(draft: Draft): Record<string, unknown> {
  const config: Record<string, unknown> = {
    name: draft.name.trim(),
    transport: draft.transport,
    allowDestructive: draft.allowDestructive,
    allowPrivate: draft.allowPrivate,
  };
  if (draft.transport === "stdio") {
    config.command = draft.command.trim();
    const args = lines(draft.args);
    if (args.length > 0) config.args = args;
    const env = parsePairs(draft.env, "=");
    if (env) config.env = env;
    if (draft.cwd.trim()) config.cwd = draft.cwd.trim();
  } else {
    config.url = draft.url.trim();
    const headers = parsePairs(draft.headers, ":");
    if (headers) config.headers = headers;
  }
  const timeout = Number(draft.timeoutMs);
  if (Number.isFinite(timeout) && timeout > 0) config.timeoutMs = Math.floor(timeout);
  const allowTools = splitList(draft.allowTools);
  if (allowTools.length > 0) config.allowTools = allowTools;
  const denyTools = splitList(draft.denyTools);
  if (denyTools.length > 0) config.denyTools = denyTools;
  return config;
}

export function commandLine(server: McpServerView): string {
  if (server.transport === "http") return server.url ?? "—";
  return [server.command, ...(server.args ?? [])].filter(Boolean).join(" ") || "—";
}

export function formatTime(value?: string): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}
