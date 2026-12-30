export function hhmm(ts: number): string {
  const date = new Date(ts);
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes}:${String(seconds).padStart(2, "0")}` : `${seconds}s`;
}

export function durationText(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const seconds = ms / 1000;
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} 秒`;
  return `${Math.floor(seconds / 60)} 分 ${Math.round(seconds % 60)} 秒`;
}

export function usedTimeText(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return `用时 ${durationText(ms)}`;
}

export function fileSizeText(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function errorMessage(caught: unknown): string {
  if (caught instanceof Error) return caught.message;
  if (typeof caught === "string") return caught;
  return "操作失败，请稍后重试";
}

export function newId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // ignore
  }
  return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function friendlyTool(name: string): string {
  const map: Record<string, string> = {
    web_search: "网页搜索",
    web_fetch: "读取网页",
    read_file: "读取文件",
    write_file: "写入文件",
    edit_file: "编辑文件",
    list_dir: "浏览目录",
    run_command: "执行命令",
    bash: "执行命令",
    knowledge_search: "检索知识库",
  };
  return map[name] ?? name;
}

export function asAvatar(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as { url?: unknown; dataUrl?: unknown };
  if (typeof record.url === "string") return record.url;
  if (typeof record.dataUrl === "string") return record.dataUrl;
  return undefined;
}
