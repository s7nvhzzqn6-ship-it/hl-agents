import type { ConversationSnapshot, TurnFileView, TurnView } from "@hl/contracts";
import { inlineMediaKindOfPath } from "./artifact-kinds.ts";

/** 产物引用：在 TurnFileView 上补上所属 Bot / Turn，供浮窗打开预览与下载 */
export interface ArtifactRef extends TurnFileView {
  botId: string;
  turnId?: string;
  startedAt?: number;
}

export function artifactKey(file: ArtifactRef): string {
  return file.botId + "\u0000" + file.path;
}

/** 去掉模型在工具返回前写出的占位链接，代码块内部保持不变 */
export function cleanAssistantMarkdown(text: string): string {
  let fence: string | null = null;
  return text
    .split("\n")
    .map((line) => {
      const marker = line.trim().match(/^(```|~~~)/)?.[1];
      if (marker) {
        if (!fence) fence = marker;
        else if (fence === marker) fence = null;
        return line;
      }
      if (fence) return line;
      return line
        .replace(/\[[^\]]*\]\(\s*workspace_file_link[^)]*\)/gi, "")
        .replace(/workspace_file_link\s*生成中/gi, "");
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
}

/**
 * 把回复正文里的媒体链接解析成工作区文件。
 * 支持 workspace_file_link 生成的下载链接、内联预览链接、相对路径和 `workspace:` 前缀。
 * 外部 http 链接保持原样，由 Markdown 自己渲染。
 */
export function resolveWorkspaceMedia(
  url: string,
  fallbackBotId: string,
): { botId: string; path: string; kind: "image" | "video" } | null {
  const raw = (url ?? "").trim();
  if (!raw) return null;
  let botId = fallbackBotId;
  let path = "";
  const match = /^\/api\/bots\/([^/]+)\/workspace\/(?:file|content)\?path=([^&]+)/.exec(raw);
  if (match) {
    try {
      botId = decodeURIComponent(match[1]!);
    } catch {
      botId = match[1]!;
    }
    try {
      path = decodeURIComponent(match[2]!);
    } catch {
      path = match[2]!;
    }
  } else if (raw.startsWith("workspace:")) {
    path = raw.slice("workspace:".length);
  } else if (/^https?:\/\//i.test(raw) || raw.startsWith("/") || raw.startsWith("#")) {
    return null;
  } else {
    path = raw;
  }
  const kind = inlineMediaKindOfPath(path);
  return kind ? { botId, path, kind } : null;
}

/**
 * 产物 URL 里带的是真正持有该文件的 Bot（@ 委托时和当前对话的 botId 不同）。
 * 预览必须按这个 Bot 找工作区，否则会去主对话的工作区取文件而 404。
 */
export function botIdFromArtifactUrl(
  file: Pick<TurnFileView, "url">,
  fallback: string,
): string {
  const match = /^\/api\/bots\/([^/]+)\/workspace\//.exec(file.url ?? "");
  if (!match) return fallback;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/** 从会话快照与已加载的历史聚合产物；同一 Bot 的同一路径只保留一次，按时间倒序 */
export function collectArtifacts(
  snapshot: ConversationSnapshot | null,
  active: TurnView | TurnView[] | null,
  olderTurns: TurnView[] = [],
): ArtifactRef[] {
  const turns = snapshot?.turns ?? [];
  const extras = Array.isArray(active) ? active : active ? [active] : [];
  const recent = [...turns, ...extras.filter((turn) => !turns.some((entry) => entry.id === turn.id))];
  const seenTurns = new Set(recent.map((turn) => turn.id));
  const all = [...recent, ...olderTurns.filter((turn) => !seenTurns.has(turn.id))];
  const files: ArtifactRef[] = [];
  for (const turn of all) {
    for (const file of turn.files ?? []) {
      files.push({
        ...file,
        botId: botIdFromArtifactUrl(file, turn.botId),
        turnId: turn.id,
        startedAt: turn.startedAt,
      });
    }
  }
  files.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  const seen = new Set<string>();
  return files.filter((file) => {
    const key = artifactKey(file);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
